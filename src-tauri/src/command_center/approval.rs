//! 三档审批路由（全托管 / 智能审核 / 人工审核；档位由任务选定）。
//!
//! 执行者（步骤会话）的两类请求——工具审批、向用户提问——被事件门摘下后
//! 交到这里。三档的差别只在「最终由谁拍板」，链路形状不变：
//!
//! | 档 | 谁拍板 | 流程 |
//! | --- | --- | --- |
//! | 全托管 | 没有人；**高风险操作除外** | 普通操作立刻答复：审批放行；提问选推荐选项（标签含 `(Recommended)` 者，否则第一项）；没有选项就回「请按你的建议自行决定」。高风险操作经主智能体出提问卡问你（带建议），你的答复再转达执行者 |
//! | 智能审核 | 分派者 | 请分派者裁决（`approve` / `deny` / `option:<id>` / `text:<内容>`），按裁决答复执行者 |
//! | 人工审核 | 用户（经分派者出卡问、答后转达） | 分派者用提问工具出提问卡问你（带它的建议）→ 你答了 → 引擎按你的答复转达执行者 |
//!
//! 请求记录的状态：
//!
//! ```text
//! held（已接管）─全托管─▶ auto ───────────────────────────▶ resolved
//!      │─智能审核─▶ decided ─────────────────────────────▶ resolved
//!      └─人工审核─▶ escalated（提问卡挂着你没答）─答了─▶ answered ─────▶ resolved
//! 任何一步分派者连续 3 次给不出可用结果，或答复连续 10 次送不到执行者 ─▶ failed
//! ```
//!
//! `failed` 的请求步骤标「需你答复」，仍然可以直接答复（`answer_request`）；等用户答卡期间
//! （escalated）步骤同样标「需你答复」，任务出现在「需要你处理」的角标里；答复后摘除。
//! 改审批档只对之后到达的请求生效（档位记在每条请求上）。正等着答复的步骤不看护
//! （停下来等答复是正常的）。
//!
//! 答复一律经 `TurnLauncher::resolve_approval` / `resolve_interaction`（与界面
//! 答复同一条运行时路径）。分派者的话怎么用：
//! - 智能审核：裁决本身就是答复；分派者给执行者的「一句话」只记进时间线。
//! - 人工审核 / 全托管高风险：你的答复就是决定（选了同意 / 不同意 / 某选项 → 直接用你的
//!   答复；自由填写 → 提问请求直接以这句话作答；审批请求没法附带条件，于是「拒绝 +
//!   把这句话作为后续消息发进会话」）。`answer_request` 仍在（`failed` 之后的直接答复），
//!   主会话出卡那一路的答复走同一条送达路径。

use std::sync::Arc;

use super::launcher::InteractionValue;
use super::launcher::{NewRequest, RequestMeta};
use super::model::*;
use super::prompts::{self, ApprovalKind, RequestView};
use super::risk::classify_risk;
use super::service::CommandCenterService;

/// 分派者处理同一个请求的尝试上限。
pub(crate) const MAX_REQUEST_TRIES: u32 = 3;
/// 答复送达执行者的尝试上限。
pub(crate) const MAX_RESOLVE_TRIES: u32 = 10;
const AUTO_TEXT_ANSWER: &str = "（全托管）请按你的建议自行决定并继续推进";
/// 时间线事件：全托管下的高风险请求转给了用户（R5 乙）。
pub(super) const HIGH_RISK_EVENT: &str = "request_escalated_high_risk";
const DENY_TEXT: &str = "用户不同意这项请求，请不要执行，并说明你的替代做法。";

/// 答复执行者的动作。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResolveAction {
    Approval(bool),
    Interaction(InteractionValue),
}

/// 请求处理过程中对所在步骤注意标记的调整。
enum StepFlag {
    /// 需要用户亲自答复。
    SetManualReview,
    /// 这个步骤不再有等着用户答复的请求。
    ClearManualReview,
}

/// 落库的请求内容：给界面渲染用的规范形状。运行时的原始内容不落库（只留在
/// 内存里给分派者看）。
///
/// - 工具审批：`{tool, summary, approval_kind}`
/// - 向用户提问：`{prompt, options: [{id, label, description?}], allow_multiple,
///   allow_custom_text}`
pub(crate) fn display_payload(kind: &str, meta: &RequestMeta) -> serde_json::Value {
    if kind == REQUEST_KIND_APPROVAL {
        return serde_json::json!({
            "tool": meta.tool,
            "summary": meta.summary,
            "approval_kind": meta.approval_kind,
        });
    }
    let options: Vec<serde_json::Value> = meta
        .options
        .iter()
        .map(|o| {
            let mut value = serde_json::json!({"id": o.id, "label": o.label});
            if let Some(description) = &o.description {
                if let Some(object) = value.as_object_mut() {
                    object.insert("description".to_string(), serde_json::json!(description));
                }
            }
            value
        })
        .collect();
    serde_json::json!({
        "prompt": meta.prompt,
        "options": options,
        "allow_multiple": meta.allow_multiple,
        "allow_custom_text": meta.allow_custom_text,
    })
}

fn request_data(rec: &RequestRecord) -> Option<serde_json::Value> {
    Some(serde_json::json!({
        "request_id": rec.id,
        "kind": rec.kind,
        "state": rec.state,
    }))
}

fn view_of<'a>(
    kind: &'a str,
    meta: &'a RequestMeta,
    payload: &'a serde_json::Value,
) -> RequestView<'a> {
    RequestView {
        kind,
        approval_kind: &meta.approval_kind,
        tool: meta.tool.as_deref(),
        summary: meta.summary.as_deref(),
        prompt: meta.prompt.as_deref(),
        options: &meta.options,
        allow_multiple: meta.allow_multiple,
        allow_custom_text: meta.allow_custom_text,
        payload,
    }
}

/// 全托管的自动答复：审批放行；提问选推荐选项；没有选项就让它自行决定。
pub(crate) fn auto_decision(kind: &str, meta: &RequestMeta) -> Decision {
    if kind == REQUEST_KIND_APPROVAL {
        return Decision::approve();
    }
    match recommended_option(&meta.options) {
        Some(id) => Decision::option(id),
        None => Decision::text(AUTO_TEXT_ANSWER),
    }
}

/// 推荐选项：标签含 `(Recommended)`（不分大小写）者，否则第一项。
fn recommended_option(options: &[TapOption]) -> Option<&str> {
    options
        .iter()
        .find(|o| o.label.to_lowercase().contains("(recommended)"))
        .or_else(|| options.first())
        .map(|o| o.id.as_str())
        .filter(|id| !id.is_empty())
}

/// 给人看的答复（把选项 id 换成标签）。
pub(crate) fn decision_label(decision: &Decision, meta: &RequestMeta) -> String {
    match decision.option_id() {
        Some(id) => {
            let label = meta
                .options
                .iter()
                .find(|o| o.id == id)
                .map(|o| o.label.clone())
                .unwrap_or_else(|| id.to_string());
            format!("选择「{label}」")
        }
        None => decision.label(),
    }
}

/// 把一个裁决换算成给执行者的答复，以及可选的后续消息。
///
/// 提问请求可以带文字，裁决直接作答。审批请求只有同意 / 拒绝两种：裁决是
/// 自由文字时不能「有条件同意」，所以拒绝，并把想说的话作为后续消息送进
/// 会话（`relay` 是分派者转述的那句，没有就用裁决里的原文）。
pub(crate) fn resolve_action(
    kind: &str,
    meta: &RequestMeta,
    decision: &Decision,
    relay: Option<&str>,
) -> (ResolveAction, Option<String>) {
    if kind == REQUEST_KIND_APPROVAL {
        if decision.is_approve() {
            return (ResolveAction::Approval(true), None);
        }
        if decision.is_deny() {
            return (ResolveAction::Approval(false), None);
        }
        let text = relay
            .map(str::to_string)
            .or_else(|| decision.free_text().map(str::to_string))
            .or_else(|| {
                decision
                    .option_id()
                    .map(|id| format!("用户没有批准这项操作，而是选择了：{id}"))
            })
            .unwrap_or_else(|| "用户没有批准这项操作".to_string());
        return (ResolveAction::Approval(false), Some(text));
    }
    if let Some(id) = decision.option_id() {
        return (
            ResolveAction::Interaction(InteractionValue::Option(id.to_string())),
            None,
        );
    }
    if let Some(text) = decision.free_text() {
        let text = relay.unwrap_or(text).to_string();
        return (
            ResolveAction::Interaction(InteractionValue::Text(text)),
            None,
        );
    }
    if decision.is_approve() {
        // 对提问说「同意」= 替用户选推荐项。
        return match recommended_option(&meta.options) {
            Some(id) => (
                ResolveAction::Interaction(InteractionValue::Option(id.to_string())),
                None,
            ),
            None => (
                ResolveAction::Interaction(InteractionValue::Text("同意，请继续。".to_string())),
                None,
            ),
        };
    }
    (
        ResolveAction::Interaction(InteractionValue::Text(DENY_TEXT.to_string())),
        None,
    )
}

fn answer_decision(answer: &AnswerValue) -> Decision {
    match answer {
        AnswerValue::Approve => Decision::approve(),
        AnswerValue::Deny => Decision::deny(),
        AnswerValue::Option(id) => Decision::option(id),
        AnswerValue::Text(text) => Decision::text(text),
    }
}

/// 时间线里「已转给你确认：…」后面跟的东西：工具名与请求自带的说明（有命令时
/// 说明就是命令本身），缺哪个就只写哪个。
fn request_subject(rec: &RequestRecord) -> String {
    let text = |key: &str| {
        rec.payload
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    match (text("tool"), text("summary")) {
        (Some(tool), Some(summary)) => format!("{tool}：{summary}"),
        (Some(only), None) | (None, Some(only)) => only,
        (None, None) => "执行者的请求".to_string(),
    }
}

/// 请求的内容（往来卡片的照实记录；手里是刚到的请求元数据，不是已落库的记录）：
/// 工具审批带工具名与自带说明，提问带原文，都缺就一句兜底。与 [`request_subject`] 同一口径。
fn request_subject_text(meta: &RequestMeta) -> String {
    match (
        meta.tool
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        meta.summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(tool), Some(summary)) => format!("{tool}：{summary}"),
        (Some(only), None) | (None, Some(only)) => only.to_string(),
        (None, None) => "执行者的请求".to_string(),
    }
}

/// 请求刚被接管时写进时间线的一句话。
fn held_text(incoming: &NewRequest) -> String {
    if incoming.kind == REQUEST_KIND_APPROVAL {
        let what = incoming
            .meta
            .tool
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(incoming
                .meta
                .summary
                .as_deref()
                .filter(|s| !s.trim().is_empty()))
            .map(|s| format!("：{}", truncate_chars(s.trim(), 200)))
            .unwrap_or_default();
        return format!("执行者请求确认一项操作{what}");
    }
    let prompt = incoming.meta.prompt.as_deref().unwrap_or_default().trim();
    if prompt.is_empty() {
        "执行者提出询问".to_string()
    } else {
        format!("执行者提出询问：{}", truncate_chars(prompt, 200))
    }
}

impl CommandCenterService {
    fn request_meta(&self, id: &str) -> RequestMeta {
        self.lock_rt()
            .request_meta
            .get(id)
            .cloned()
            .unwrap_or_default()
    }

    /// 占住一个请求并记一次「请分派者处理」的尝试；已被占住返回 `None`。
    fn claim_dispatch(&self, id: &str) -> Option<u32> {
        let mut rt = self.lock_rt();
        if !rt.in_flight_requests.insert(id.to_string()) {
            return None;
        }
        let count = rt.request_attempts.entry(id.to_string()).or_insert(0);
        *count += 1;
        Some(*count)
    }

    /// 占住一个请求并记一次「答复送达」的尝试；已被占住返回 `None`。
    fn claim_resolve(&self, id: &str) -> Option<u32> {
        let mut rt = self.lock_rt();
        if !rt.in_flight_requests.insert(id.to_string()) {
            return None;
        }
        let count = rt.resolve_attempts.entry(id.to_string()).or_insert(0);
        *count += 1;
        Some(*count)
    }

    fn release_request(&self, id: &str) {
        self.lock_rt().in_flight_requests.remove(id);
    }

    /// 请求到了终态：清掉占位与计数（请求内容留着，`failed` 之后用户还可能答复）。
    fn retire_request(&self, id: &str) {
        let mut rt = self.lock_rt();
        rt.in_flight_requests.remove(id);
        rt.request_attempts.remove(id);
        rt.resolve_attempts.remove(id);
    }

    fn request_is_idle(&self, id: &str, dispatch: bool) -> bool {
        let rt = self.lock_rt();
        if rt.in_flight_requests.contains(id) {
            return false;
        }
        let attempts = if dispatch {
            rt.request_attempts.get(id).copied().unwrap_or(0) < MAX_REQUEST_TRIES
        } else {
            rt.resolve_attempts.get(id).copied().unwrap_or(0) < MAX_RESOLVE_TRIES
        };
        attempts
    }

    async fn load_request(&self, id: &str) -> Result<RequestRecord, String> {
        let wanted = id.to_string();
        self.db(move |s| s.get_request(&wanted)).await
    }

    /// 请求所在的步骤与任务。
    async fn load_request_context(&self, rec: &RequestRecord) -> Result<(Task, Step), String> {
        let step_id = rec
            .step_id
            .clone()
            .ok_or_else(|| "这个请求没有关联的步骤".to_string())?;
        self.db(move |s| {
            s.get_step_with_task(&step_id)
                .map(|(step, task)| (task, step))
        })
        .await
    }

    /// 更新请求记录、调整所在步骤的注意标记、写一条时间线。
    async fn close_request(
        &self,
        mut rec: RequestRecord,
        state: RequestState,
        step_flag: Option<StepFlag>,
        event: NewEvent,
    ) -> Result<(), String> {
        rec.state = state.as_str().to_string();
        if !state.is_open() {
            rec.resolved_at = Some(self.now());
        }
        let step_id = rec.step_id.clone();
        let request_id = rec.id.clone();
        let task_id = rec.task_id.clone();
        // 答复落地（已答复 / 已转达）就收掉「等你答复」那一行说明（02 的 17.1：回到正路时解决）。
        let settling = matches!(state, RequestState::Answered | RequestState::Resolved);
        let now = self.now();
        let written = self
            .db(move |s| {
                s.update_request(&rec)?;
                if settling {
                    if let Some(step_id) = step_id.as_deref() {
                        s.resolve_step_stops(step_id, Some(StopKind::AwaitingAnswer), now)?;
                    }
                }
                if let (Some(step_id), Some(flag)) = (step_id, step_flag) {
                    if let Ok(mut step) = s.get_step(&step_id) {
                        let change = match flag {
                            StepFlag::SetManualReview => {
                                matches!(step.attention, Attention::None | Attention::Stuck)
                            }
                            StepFlag::ClearManualReview => {
                                step.attention == Attention::ManualReview
                                    && !s.list_open_requests(Some(&task_id))?.iter().any(|r| {
                                        r.id != request_id
                                            && r.step_id.as_deref() == Some(step_id.as_str())
                                    })
                            }
                        };
                        if change {
                            step.attention = match flag {
                                StepFlag::SetManualReview => Attention::ManualReview,
                                StepFlag::ClearManualReview => Attention::None,
                            };
                            step.updated_at = now;
                            s.update_step(&step)?;
                        }
                    }
                }
                Ok(s.add_event(&event)?)
            })
            .await?;
        if let Some(written) = written {
            self.emit_event(&written);
        }
        Ok(())
    }

    /// 把事件门摘下的新请求入库，并按任务当前档位路由。
    pub(super) async fn ingest_requests(self: &Arc<Self>) -> Result<(), String> {
        let batch: Vec<NewRequest> = {
            let mut rt = self.lock_rt();
            let mut batch = Vec::new();
            while let Ok(incoming) = rt.request_rx.try_recv() {
                batch.push(incoming);
            }
            batch
        };
        for incoming in batch {
            self.admit_request(incoming).await?;
        }
        Ok(())
    }

    async fn admit_request(self: &Arc<Self>, incoming: NewRequest) -> Result<(), String> {
        let step_id = incoming.step_id.clone();
        let loaded = self.db(move |s| s.get_step_with_task(&step_id)).await;
        let Ok((step, task)) = loaded else {
            return Ok(());
        };
        if step.status != StepStatus::Running {
            return Ok(()); // 回合已经结束，请求随之中止
        }
        // R5：每个请求先分级（提问一律普通）。类别只留在内存里，给裁决提示词与
        // 时间线用；等级记在请求记录上。
        let (risk, category) = classify_risk(
            &incoming.kind,
            Some(incoming.meta.approval_kind.as_str()),
            incoming.meta.tool.as_deref(),
            incoming.meta.summary.as_deref(),
            &incoming.meta.raw_payload,
            &step.project_path,
        );
        let now = self.now();
        let text = held_text(&incoming);
        // 往来卡片里的对方名（执行者显示名）：先取——下面建 rec 要挪走 step / task 的字段。
        let agent_name = super::step_agent::agent_name_with(
            &*self.agent_label_probe(),
            &super::engine::executor_agent(&step, &task),
        );
        let rec = RequestRecord {
            id: uuid::Uuid::new_v4().simple().to_string(),
            task_id: task.id,
            step_id: Some(step.id),
            session_key: incoming.session_key.clone(),
            kind: incoming.kind.clone(),
            request_key: incoming.request_key.clone(),
            payload: display_payload(&incoming.kind, &incoming.meta),
            state: RequestState::Held.as_str().to_string(),
            tier: task.tier,
            dispatcher_summary: None,
            dispatcher_suggestion: None,
            final_answer: None,
            created_at: now,
            resolved_at: None,
            risk: risk.as_str().to_string(),
            escalated_reason: None,
            dispatcher_reason: None,
        };
        let mut meta = incoming.meta.clone();
        meta.risk_category = category;
        self.lock_rt().request_meta.insert(rec.id.clone(), meta);
        let event = NewEvent::new(
            &rec.task_id,
            rec.step_id.as_deref(),
            "request_held",
            text,
            request_data(&rec),
            now,
        );
        let stored = rec.clone();
        let task_id = rec.task_id.clone();
        let written = self
            .db(move |s| {
                // 任务已经关上（取消 / 删除，D1）就不接管：不留一条没有任务的请求。
                if !matches!(
                    s.task_status(&task_id)?,
                    Some(status) if status != TaskStatus::Cancelled
                ) {
                    return Ok(None);
                }
                s.insert_request(&stored)?;
                s.add_event(&event)
            })
            .await?;
        let Some(written) = written else {
            return Ok(());
        };
        self.emit_event(&written);
        // 往来记录：执行者发来的请求是往来——提问归「消息」、请求用某个工具归「工具」
        // （往来卡片的归法：发给谁/谁发来、消息还是工具）。内容照实记（提问原文 / 工具与自带说明）。
        if incoming.kind == REQUEST_KIND_APPROVAL {
            self.log_interaction(super::interactions::NewInteraction::without_result(
                &rec.task_id,
                rec.step_id.as_deref(),
                Some(i64::from(step.position)),
                super::interactions::InteractionDirection::FromExecutor,
                super::interactions::InteractionKind::Tool,
                "tool_request",
                Some(&agent_name),
                &format!(
                    "第 {} 步请求使用 {}",
                    step.position,
                    incoming.meta.tool.as_deref().unwrap_or("某个工具")
                ),
                &truncate_chars(&request_subject_text(&incoming.meta), 2000),
            ))
            .await;
        } else {
            self.log_interaction(super::interactions::NewInteraction::without_result(
                &rec.task_id,
                rec.step_id.as_deref(),
                Some(i64::from(step.position)),
                super::interactions::InteractionDirection::FromExecutor,
                super::interactions::InteractionKind::Message,
                "question",
                Some(&agent_name),
                &format!("提问（第 {} 步）", step.position),
                &truncate_chars(
                    incoming
                        .meta
                        .prompt
                        .as_deref()
                        .unwrap_or("（没有具体内容）"),
                    2000,
                ),
            ))
            .await;
        }
        self.route_request(&rec);
        Ok(())
    }

    /// 按任务当前档位把一个 `held` 的请求派出去（每条路径各起一个后台任务）。
    fn route_request(self: &Arc<Self>, rec: &RequestRecord) {
        match rec.tier {
            Tier::FullAuto => {
                // R5 乙：高风险操作不放行，转给用户确认。v0.10.3 需求2 后半起经主智能体：
                // 它出提问卡问你（带建议），你的答复再转达执行者。
                if rec.risk == RISK_HIGH {
                    let category = self
                        .request_meta(&rec.id)
                        .risk_category
                        .unwrap_or("高风险操作");
                    let mut next = rec.clone();
                    next.state = RequestState::Escalated.as_str().to_string();
                    next.escalated_reason = Some(ESCALATED_HIGH_RISK.to_string());
                    let event = NewEvent::new(
                        &next.task_id,
                        next.step_id.as_deref(),
                        HIGH_RISK_EVENT,
                        format!(
                            "全托管下这属于高风险操作（{category}），已交给主会话向你确认：{}",
                            request_subject(&next)
                        ),
                        request_data(&next),
                        self.now(),
                    );
                    self.spawn_job(self.clone().escalate_high_risk(next, event));
                    return;
                }
                let meta = self.request_meta(&rec.id);
                let decision = auto_decision(&rec.kind, &meta);
                let answer = decision_label(&decision, &meta);
                let mut next = rec.clone();
                next.state = RequestState::Auto.as_str().to_string();
                next.dispatcher_suggestion = Some(decision.as_str().to_string());
                next.final_answer = Some(answer.clone());
                let event = NewEvent::new(
                    &next.task_id,
                    next.step_id.as_deref(),
                    "request_auto",
                    format!("已按全托管自动处理：{answer}"),
                    request_data(&next),
                    self.now(),
                );
                self.spawn_job(self.clone().auto_answer(next, event));
            }
            Tier::SmartReview => {
                let id = rec.id.clone();
                self.spawn_job(self.clone().decide_request(id));
            }
            Tier::ManualReview => {
                let id = rec.id.clone();
                self.spawn_job(self.clone().escalate_request(id));
            }
        }
    }

    /// 等主会话带话的请求（Escalated）接着再问一轮：上一轮的引擎侧失败了（回话认不出 /
    /// 进程死了）或者应用重启把内存态清了。正在问的（含正在等用户答卡的）被 in-flight
    /// 占位挡住，不会重复问。人工审核走转你，全托管高风险走高风险转你。
    fn route_escalated(self: &Arc<Self>, rec: &RequestRecord) {
        let id = rec.id.clone();
        if rec.tier == Tier::ManualReview {
            self.spawn_job(self.clone().escalate_request(id));
        } else {
            self.spawn_job(self.clone().ask_high_risk(id));
        }
    }

    /// 全托管下的高风险请求：先落「已转给你」（角标 / 停下说明在等用户时就已经在了），
    /// 再请主智能体出提问卡问你，拿到答复走转达（v0.10.3 需求2 后半）。
    async fn escalate_high_risk(self: Arc<Self>, rec: RequestRecord, event: NewEvent) {
        let category = self
            .request_meta(&rec.id)
            .risk_category
            .unwrap_or("高风险操作")
            .to_string();
        let stop_step_id = rec.step_id.clone();
        let id = rec.id.clone();
        if let Err(e) = self
            .close_request(
                rec,
                RequestState::Escalated,
                Some(StepFlag::SetManualReview),
                event,
            )
            .await
        {
            self.record_error(format!("高风险请求没能转给用户：{e}"));
            return;
        }
        // 「停下的说明」：全托管下的高风险操作停下来等你确认。
        if let Some(step_id) = stop_step_id {
            if let Ok((step, _)) = self.db(move |s| s.get_step_with_task(&step_id)).await {
                self.write_stop(
                    &step,
                    StopKind::AwaitingAnswer,
                    format!("全托管下这属于高风险操作（{category}），已交给主会话向你确认"),
                    None,
                    StopBy::System,
                )
                .await;
            }
        }
        // 接着就请主智能体出提问卡问你（带建议），拿到答复走转达。
        self.ask_high_risk(id).await;
    }

    /// 全托管高风险的「问你」那一轮（占位重试计数与转你同闸）。
    async fn ask_high_risk(self: Arc<Self>, id: String) {
        let Some(attempt) = self.claim_dispatch(&id) else {
            return;
        };
        let asked = self.ask_inner(&id, true).await;
        self.release_request(&id);
        match asked {
            Ok(true) => {
                let me = Arc::clone(&self);
                let rid = id.clone();
                self.spawn_job(async move {
                    me.resolve_request(&rid, None).await;
                });
            }
            Ok(false) => {}
            Err(e) => self.dispatcher_gave_up(&id, attempt, e).await,
        }
    }

    async fn auto_answer(self: Arc<Self>, rec: RequestRecord, event: NewEvent) {
        let id = rec.id.clone();
        if let Err(e) = self
            .close_request(rec, RequestState::Auto, None, event)
            .await
        {
            self.record_error(format!("自动答复没能记下：{e}"));
            return;
        }
        self.resolve_request(&id, None).await;
    }

    async fn decide_request(self: Arc<Self>, id: String) {
        let Some(attempt) = self.claim_dispatch(&id) else {
            return;
        };
        let decided = self.decide_inner(&id).await;
        self.release_request(&id);
        match decided {
            Ok(true) => self.resolve_request(&id, None).await,
            Ok(false) => {}
            Err(e) => self.dispatcher_gave_up(&id, attempt, e).await,
        }
    }

    async fn decide_inner(&self, id: &str) -> Result<bool, String> {
        let rec = self.load_request(id).await?;
        if rec.state != RequestState::Held.as_str() {
            return Ok(false);
        }
        let (task, step) = self.load_request_context(&rec).await?;
        let meta = self.request_meta(id);
        let view = view_of(&rec.kind, &meta, &meta.raw_payload);
        let risk = match (rec.risk.as_str(), meta.risk_category) {
            (RISK_HIGH, Some(category)) => format!("高风险（{category}）"),
            (RISK_HIGH, None) => "高风险".to_string(),
            _ => "普通操作".to_string(),
        };
        let prompt =
            prompts::approval_prompt_of(ApprovalKind::Decide, &task, &step, &view, &risk, "");
        let text = self
            .ask_dispatcher(&task, DispatcherTurn::DECIDE, Some(&step.id), prompt)
            .await?;
        let parsed =
            prompts::parse_decision(&text).ok_or_else(|| "分派者的裁决无法识别".to_string())?;
        let answer = decision_label(&parsed.decision, &meta);
        let reply_text = parsed
            .reply
            .as_deref()
            .unwrap_or_default()
            .trim()
            .to_string();
        let note = if reply_text.is_empty() {
            String::new()
        } else {
            format!("（分派者说明：{}）", truncate_chars(&reply_text, 200))
        };
        // 往来记录（v0.10.3 需求2 前半）：裁决是主智能体的一次往来——裁决工具审批归「工具」，卡片
        // 写明哪一步、同意还是拒绝、一句理由（确认21）；裁决提问（选了哪一项 / 回了一句）归「消息」。
        {
            let (kind, detail, summary, content) = if rec.kind == REQUEST_KIND_APPROVAL {
                let verdict_word = if parsed.decision.is_approve() {
                    "同意"
                } else if parsed.decision.is_deny() {
                    "拒绝"
                } else {
                    "裁决"
                };
                let tool = meta.tool.as_deref().unwrap_or("某个工具").trim();
                let reason = if reply_text.is_empty() {
                    "（没有写理由）"
                } else {
                    reply_text.as_str()
                };
                (
                    super::interactions::InteractionKind::Tool,
                    "verdict_tool",
                    format!("第 {} 步：{}使用 {}", step.position, verdict_word, tool),
                    format!("{}使用 {}：{reason}", verdict_word, tool),
                )
            } else {
                let content = if reply_text.is_empty() {
                    answer.clone()
                } else {
                    format!("{answer}：{reply_text}")
                };
                (
                    super::interactions::InteractionKind::Message,
                    "verdict_reply",
                    format!("答复（第 {} 步）", step.position),
                    content,
                )
            };
            self.log_interaction(super::interactions::NewInteraction::without_result(
                &rec.task_id,
                rec.step_id.as_deref(),
                Some(i64::from(step.position)),
                super::interactions::InteractionDirection::ToExecutor,
                kind,
                detail,
                Some(&super::step_agent::agent_name_with(
                    &*self.agent_label_probe(),
                    &super::engine::executor_agent(&step, &task),
                )),
                &summary,
                &truncate_chars(&content, 2000),
            ))
            .await;
        }
        let mut next = rec.clone();
        next.state = RequestState::Decided.as_str().to_string();
        next.dispatcher_suggestion = Some(parsed.decision.as_str().to_string());
        next.final_answer = Some(answer.clone());
        let event = NewEvent::new(
            &next.task_id,
            next.step_id.as_deref(),
            "request_decided",
            format!("分派者已审核执行者的请求：{answer}{note}"),
            request_data(&next),
            self.now(),
        );
        self.close_request(next, RequestState::Decided, None, event)
            .await?;
        Ok(true)
    }

    async fn escalate_request(self: Arc<Self>, id: String) {
        let Some(attempt) = self.claim_dispatch(&id) else {
            return;
        };
        let escalated = self.ask_inner(&id, false).await;
        self.release_request(&id);
        match escalated {
            Ok(true) => {
                let me = Arc::clone(&self);
                let rid = id.clone();
                self.spawn_job(async move {
                    me.resolve_request(&rid, None).await;
                });
            }
            Ok(false) => {}
            Err(e) => self.dispatcher_gave_up(&id, attempt, e).await,
        }
    }

    /// 「把事带给你」的那一轮（人工审核的请求与全托管的高风险同一条路，v0.10.3 需求2 后半）：
    /// ① 首次先把请求标成「已转给你」（Escalated + 步骤「需你答复」+ 停下说明）——提问卡挂着
    /// 等你的时候，角标与说明要已经在了；② 请主智能体出提问卡问你（带它的建议），拿到你的
    /// 答复（决定格式）记成已答复、走转达。引擎侧失败由调用方按重试计数处置。
    async fn ask_inner(self: &Arc<Self>, id: &str, high_risk: bool) -> Result<bool, String> {
        let rec = self.load_request(id).await?;
        if !matches!(
            RequestState::parse(&rec.state),
            Some(RequestState::Held) | Some(RequestState::Escalated)
        ) {
            return Ok(false);
        }
        let (task, step) = self.load_request_context(&rec).await?;
        let meta = self.request_meta(id);
        let view = view_of(&rec.kind, &meta, &meta.raw_payload);
        // ① 首次先落「已转给你」；重试（已是 Escalated）不再重复写事件。
        if rec.state == RequestState::Held.as_str() {
            let subject = request_subject(&rec);
            let mut marked = rec.clone();
            marked.state = RequestState::Escalated.as_str().to_string();
            let event = NewEvent::new(
                &marked.task_id,
                marked.step_id.as_deref(),
                if high_risk {
                    HIGH_RISK_EVENT
                } else {
                    "request_escalated"
                },
                if high_risk {
                    format!(
                        "全托管下这属于高风险操作（{}），已交给主会话向你确认：{subject}",
                        meta.risk_category.unwrap_or("高风险操作")
                    )
                } else {
                    format!("执行者有询问，需要你答复：{subject}（主会话正把它带给你）")
                },
                request_data(&marked),
                self.now(),
            );
            self.close_request(
                marked,
                RequestState::Escalated,
                Some(StepFlag::SetManualReview),
                event,
            )
            .await?;
            let stop_text = if high_risk {
                format!(
                    "全托管下这属于高风险操作（{}），已交给主会话向你确认：{subject}",
                    meta.risk_category.unwrap_or("高风险操作")
                )
            } else {
                format!("执行者有询问，需要你答复：{subject}")
            };
            self.write_stop(
                &step,
                StopKind::AwaitingAnswer,
                stop_text,
                None,
                StopBy::Lead,
            )
            .await;
        }
        // ② 主智能体出提问卡问你；拿到你的答复（决定格式）记成已答复、走转达。
        let prompt = prompts::approval_prompt_of_with_risk(
            ApprovalKind::Escalate,
            &task,
            &step,
            &view,
            "",
            "",
            if high_risk {
                meta.risk_category.unwrap_or("高风险操作")
            } else {
                ""
            },
        );
        let kind = if high_risk {
            DispatcherTurn::ASK
        } else {
            DispatcherTurn::RELAY
        };
        let text = self
            .ask_dispatcher(&task, kind, Some(&step.id), prompt)
            .await?;
        let parsed =
            prompts::parse_decision(&text).ok_or_else(|| "主智能体没能给出你的答复".to_string())?;
        self.record_user_answer(&rec, &parsed.decision, &meta)
            .await?;
        Ok(true)
    }

    /// 「问你」的轮次拿到了答复：记成已答复（照 [`Self::answer_request`] 的记法）。送达由调用方
    /// 在释放分派者占位之后另起（同一把 in-flight 占位，不能在问的那轮里同步送）。
    async fn record_user_answer(
        &self,
        rec: &RequestRecord,
        decision: &Decision,
        meta: &RequestMeta,
    ) -> Result<(), String> {
        let text = decision_label(decision, meta);
        let mut next = rec.clone();
        next.state = RequestState::Answered.as_str().to_string();
        next.dispatcher_suggestion = Some(decision.as_str().to_string());
        next.final_answer = Some(text.clone());
        let event = NewEvent::new(
            &next.task_id,
            next.step_id.as_deref(),
            "request_answered",
            format!("你已答复执行者的请求：{text}，正在转达"),
            request_data(&next),
            self.now(),
        );
        self.close_request(
            next,
            RequestState::Answered,
            Some(StepFlag::ClearManualReview),
            event,
        )
        .await?;
        Ok(())
    }

    /// 最近一次「问用户」的轮次里，主会话有没有「问过且答了」（出过提问卡、用户答了，按请求号配对，
    /// 走查修复 B1）：人工审核档的处置
    /// 据此区分「问过了、用户答了」（动作照执行）与「没问 / 没人答」（只记建议）。
    pub(crate) fn lead_ask_user_answered(&self, task_id: &str) -> bool {
        self.lock_rt()
            .ask_user_answered
            .get(task_id)
            .copied()
            .unwrap_or(false)
    }

    /// 分派者没给出可用结果：不到上限就等下一次巡检再试，到上限转人工。
    async fn dispatcher_gave_up(&self, id: &str, attempt: u32, err: String) {
        let err = truncate_chars(err.trim(), 300);
        let Ok(rec) = self.load_request(id).await else {
            return;
        };
        if attempt < MAX_REQUEST_TRIES {
            let escalated = RequestState::parse(&rec.state) == Some(RequestState::Escalated);
            let retry_word = if escalated {
                "主会话没能把这件事带给你"
            } else {
                "分派者暂时没能处理执行者的请求"
            };
            let event = NewEvent::new(
                &rec.task_id,
                rec.step_id.as_deref(),
                "request_retry",
                format!("{retry_word}（第 {attempt}/{MAX_REQUEST_TRIES} 次）：{err}，稍后会再试"),
                request_data(&rec),
                self.now(),
            );
            // 状态原样留着：Held 的下一次巡检重新路由；Escalated 的由 route_escalated 接着问。
            let state = RequestState::parse(&rec.state).unwrap_or(RequestState::Held);
            let _ = self.close_request(rec, state, None, event).await;
            return;
        }
        let event = NewEvent::new(
            &rec.task_id,
            rec.step_id.as_deref(),
            "request_failed",
            format!(
                "分派者连续 {MAX_REQUEST_TRIES} 次都没能处理执行者的请求，需要你直接答复（{err}）"
            ),
            request_data(&rec),
            self.now(),
        );
        let stop_step_id = rec.step_id.clone();
        let _ = self
            .close_request(
                rec,
                RequestState::Failed,
                Some(StepFlag::SetManualReview),
                event,
            )
            .await;
        if let Some(step_id) = stop_step_id {
            if let Ok((step, _)) = self.db(move |s| s.get_step_with_task(&step_id)).await {
                self.write_stop(
                    &step,
                    StopKind::AwaitingAnswer,
                    format!(
                        "分派者连续 {MAX_REQUEST_TRIES} 次都没能处理执行者的请求，需要你直接答复（{err}）"
                    ),
                    None,
                    StopBy::System,
                )
                .await;
            }
        }
        self.retire_request(id);
    }

    /// 上一次没处理完的请求再试一次：`held` 的重新请分派者，已有答复但没送到
    /// 执行者的重新送达。
    pub(super) async fn retry_stalled_requests(self: &Arc<Self>) -> Result<(), String> {
        let open = self.db(|s| s.list_open_requests(None)).await?;
        for rec in open {
            match RequestState::parse(&rec.state) {
                Some(RequestState::Held) => {
                    if self.request_is_idle(&rec.id, true) {
                        self.route_request(&rec);
                    }
                }
                // v0.10.3 需求2 后半：等主会话带话的请求（Escalated），上一轮引擎侧失败或
                // 重启把内存态清了的，巡检接着再问一轮；正在问的（含正等用户答卡的）被
                // in-flight 占位挡住，不会重复问。
                Some(RequestState::Escalated) if rec.tier != Tier::SmartReview => {
                    if self.request_is_idle(&rec.id, true) {
                        self.route_escalated(&rec);
                    }
                }
                Some(RequestState::Auto | RequestState::Decided | RequestState::Answered) => {
                    if self.request_is_idle(&rec.id, false) {
                        let me = Arc::clone(self);
                        let id = rec.id.clone();
                        self.spawn_job(async move {
                            me.resolve_request(&id, None).await;
                        });
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// 用户在处理面板里答复（人工审核的转述，或分派者处理不了之后的手动答复）。
    pub async fn answer_request(
        self: &Arc<Self>,
        request_id: &str,
        answer: AnswerValue,
    ) -> Result<(), String> {
        if matches!(&answer, AnswerValue::Text(t) if t.trim().is_empty()) {
            return Err("答复内容不能为空".to_string());
        }
        let rec = self.load_request(request_id).await?;
        let why_not = match RequestState::parse(&rec.state) {
            Some(RequestState::Escalated) | Some(RequestState::Failed) => None,
            Some(RequestState::Answered) => Some("这个请求正在转达中"),
            Some(RequestState::Resolved) => Some("这个请求已经答复过了"),
            Some(_) => Some("这个请求还没有转述给你，暂时不能答复"),
            None => Some("这个请求的状态无法识别"),
        };
        if let Some(why) = why_not {
            return Err(why.to_string());
        }
        let decision = answer_decision(&answer);
        let meta = self.request_meta(&rec.id);
        let text = decision_label(&decision, &meta);
        let mut next = rec.clone();
        next.state = RequestState::Answered.as_str().to_string();
        next.dispatcher_suggestion = Some(decision.as_str().to_string());
        next.final_answer = Some(text.clone());
        let event = NewEvent::new(
            &next.task_id,
            next.step_id.as_deref(),
            "request_answered",
            format!("你已答复执行者的请求：{text}，正在转达"),
            request_data(&next),
            self.now(),
        );
        self.close_request(
            next,
            RequestState::Answered,
            Some(StepFlag::ClearManualReview),
            event,
        )
        .await?;
        let id = request_id.to_string();
        self.spawn_job(self.clone().relay_after_answer(id));
        Ok(())
    }

    /// 用户答复之后：自由填写的话经分派者转达；选了同意 / 不同意 / 某选项的
    /// 直接送达。
    async fn relay_after_answer(self: Arc<Self>, id: String) {
        let rec = match self.load_request(&id).await {
            Ok(rec) => rec,
            Err(_) => return,
        };
        let is_free_text = matches!(answer_decision_text(&rec), Some(_));
        if rec.tier == Tier::ManualReview && is_free_text {
            if let Ok((task, step)) = self.load_request_context(&rec).await {
                let meta = self.request_meta(&rec.id);
                let view = view_of(&rec.kind, &meta, &meta.raw_payload);
                let answer = answer_decision_text(&rec).unwrap_or_default().to_string();
                let prompt = prompts::approval_prompt_of(
                    ApprovalKind::Relay,
                    &task,
                    &step,
                    &view,
                    "",
                    &answer,
                );
                let relayed = self
                    .ask_dispatcher(&task, DispatcherTurn::RELAY, rec.step_id.as_deref(), prompt)
                    .await;
                if let Ok(text) = relayed {
                    if let Some(reply) = prompts::parse_relay(&text) {
                        self.resolve_request(&id, Some(reply)).await;
                        return;
                    }
                }
                let event = NewEvent::new(
                    &rec.task_id,
                    rec.step_id.as_deref(),
                    "request_relay_failed",
                    "分派者没能把你的答复转述出来，已直接把你的原话转达执行者".to_string(),
                    request_data(&rec),
                    self.now(),
                );
                let _ = self.push_event(event).await;
            }
        }
        self.resolve_request(&id, None).await;
    }

    /// 把答复送给执行者；送不到就留到下一次巡检再试。
    pub(super) async fn resolve_request(self: &Arc<Self>, id: &str, relay: Option<String>) {
        let Some(attempt) = self.claim_resolve(id) else {
            return;
        };
        let outcome = self.resolve_inner(id, relay.as_deref()).await;
        self.release_request(id);
        match outcome {
            Ok(true) => self.retire_request(id),
            Ok(false) => {}
            Err(e) => self.resolve_failed(id, attempt, e).await,
        }
    }

    async fn resolve_inner(&self, id: &str, relay: Option<&str>) -> Result<bool, String> {
        let rec = self.load_request(id).await?;
        if !RequestState::parse(&rec.state).is_some_and(|s| s.is_open()) {
            return Ok(false);
        }
        let decision = rec
            .dispatcher_suggestion
            .as_deref()
            .map(Decision::lenient)
            .ok_or_else(|| "没有记下要答复的内容".to_string())?;
        let meta = self.request_meta(id);
        let (action, follow_up) = resolve_action(&rec.kind, &meta, &decision, relay);
        let delivered = match action {
            ResolveAction::Approval(approved) => {
                self.launcher
                    .resolve_approval(rec.session_key.clone(), rec.request_key.clone(), approved)
                    .await
            }
            ResolveAction::Interaction(value) => {
                self.launcher
                    .resolve_interaction(rec.session_key.clone(), rec.request_key.clone(), value)
                    .await
            }
        };
        delivered.map_err(|e| format!("答复没有送到执行者：{}", truncate_chars(e.trim(), 300)))?;
        // 往来记录（v0.10.3 需求2 前半）：人工审核档，你的答复经主智能体转达执行者——落一条
        // 「转达」消息卡（转达归「消息」这一类往来）。智能审核的裁决在 decide_inner 落过了。
        if rec.tier == Tier::ManualReview {
            let delivered_text = follow_up
                .clone()
                .unwrap_or_else(|| decision_label(&decision, &meta));
            let wanted = rec.step_id.clone();
            let context = match wanted {
                Some(step_id) => self
                    .db(move |s| {
                        s.get_step_with_task(&step_id).map(|(step, task)| {
                            (step.position, super::engine::executor_agent(&step, &task))
                        })
                    })
                    .await
                    .ok(),
                None => None,
            };
            if let Some((position, agent_id)) = context {
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &rec.task_id,
                    rec.step_id.as_deref(),
                    Some(i64::from(position)),
                    super::interactions::InteractionDirection::ToExecutor,
                    super::interactions::InteractionKind::Message,
                    "relay",
                    Some(&super::step_agent::agent_name_with(
                        &*self.agent_label_probe(),
                        &agent_id,
                    )),
                    &format!("转达你的答复（第 {position} 步）"),
                    &truncate_chars(&delivered_text, 2000),
                ))
                .await;
            }
        }
        let mut next = rec.clone();
        next.state = RequestState::Resolved.as_str().to_string();
        let event = NewEvent::new(
            &next.task_id,
            next.step_id.as_deref(),
            "request_resolved",
            "已把答复转达执行者".to_string(),
            request_data(&next),
            self.now(),
        );
        self.close_request(
            next,
            RequestState::Resolved,
            Some(StepFlag::ClearManualReview),
            event,
        )
        .await?;
        if let Some(text) = follow_up {
            self.deliver_follow_up(&rec, &text).await;
        }
        Ok(true)
    }

    async fn resolve_failed(&self, id: &str, attempt: u32, err: String) {
        let Ok(rec) = self.load_request(id).await else {
            return;
        };
        if attempt < MAX_RESOLVE_TRIES {
            if attempt == 1 {
                let event = NewEvent::new(
                    &rec.task_id,
                    rec.step_id.as_deref(),
                    "request_resolve_failed",
                    format!("{err}，稍后会再试"),
                    request_data(&rec),
                    self.now(),
                );
                let _ = self.push_event(event).await;
            }
            return;
        }
        let event = NewEvent::new(
            &rec.task_id,
            rec.step_id.as_deref(),
            "request_gave_up",
            format!("{err}；已停止自动重试，你可以直接答复，或推进 / 重试所在步骤"),
            request_data(&rec),
            self.now(),
        );
        let stop_step_id = rec.step_id.clone();
        let _ = self
            .close_request(
                rec,
                RequestState::Failed,
                Some(StepFlag::SetManualReview),
                event,
            )
            .await;
        if let Some(step_id) = stop_step_id {
            if let Ok((step, _)) = self.db(move |s| s.get_step_with_task(&step_id)).await {
                self.write_stop(
                    &step,
                    StopKind::AwaitingAnswer,
                    format!("{err}；已停止自动重试，你可以直接答复，或推进 / 重试这一步"),
                    None,
                    StopBy::System,
                )
                .await;
            }
        }
        self.retire_request(id);
    }

    /// 审批请求被「有条件拒绝」后，把想说的话补进执行者会话：回合还在就走
    /// 引导插话，否则作为新一轮发送。
    async fn deliver_follow_up(&self, rec: &RequestRecord, text: &str) {
        let Some(step_id) = rec.step_id.clone() else {
            return;
        };
        let loaded = self.db(move |s| s.get_step_with_task(&step_id)).await;
        let Ok((step, task)) = loaded else {
            return;
        };
        if step.status != StepStatus::Running {
            return;
        }
        let active = self
            .tracked_key_for_step(&step.id)
            .filter(|key| self.turn_active(key));
        if let Some(key) = active {
            if self.launcher.steer(key, text.to_string()).await.is_ok() {
                return;
            }
        }
        let agent_id = super::engine::executor_agent(&step, &task);
        let prompt = prompts::executor_turn_prompt(
            prompts::TurnKind::FollowUp {
                who: prompts::FollowUpSource::Lead.who(),
            },
            &step,
            "",
            text,
            0,
            "",
            self.step_report(&agent_id),
        );
        let _ = self.launch_turn(&step, &agent_id, prompt).await;
    }
}

/// 请求记录里用户的答复若是自由填写，返回原话；否则 `None`。
fn answer_decision_text(rec: &RequestRecord) -> Option<&str> {
    rec.dispatcher_suggestion
        .as_deref()?
        .strip_prefix("text:")
        .filter(|s| !s.trim().is_empty())
}
