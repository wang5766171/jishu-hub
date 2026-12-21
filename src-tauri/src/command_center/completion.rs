//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节；批次11 评审修复 R2 改形态，
//! 用户 2026-12-21 早裁决：「主会话的汇报 这个需求完成不对，我是要其和普通会话一样发给我，
//! 而不是现在固定在下面一大块，这个也修复」）。
//!
//! 任务**首次**进入 `TaskStatus::Done`（`derive_task_status` 由步骤推得、`refresh_task_status`
//! 写进档案库）、至少跑过一个步骤、且完成时刻不早于本功能的上线时点（D28 甲：升级前就已
//! Done 的存量一律不补发，时点见 [`super::store::Store::completion_report_since`]）时触发
//! **一次**：hub 把「任务已完成」连同保底摘要的事实行（[`completion_summary_of`]，确定性、
//! 不依赖模型）作为**一条普通消息**经「用户在主会话里说话」的正常路径（
//! `send_lead_messages`，与停住转告同一条路）送进主会话，汇报要求话术包在
//! `<JISHU-TASK-COMPLETION-REPORT>` 标记对里附在同一条消息的后缀位（按注入硬边界，
//! 禁止前缀；回放剥离链剥掉后用户气泡只剩引子），主会话用它正常的回话汇报一次——
//! **这条回话就是对话流里一条普通的助手消息**，不再有固定在消息列尾部的汇报卡片。
//!
//! - 「已发起」记在时间线事件里（[`COMPLETION_REPORTED_EVENT`]，**发送前先写**——与停住
//!   转告同款：防巡检重复发起，发送失败只丢这一次、不重试到死）；`data` 带保底摘要
//!   （跨端 snake_case），卡片退役后前端不再消费它，只作排查凭据。档案库版本不动
//!   （v11 不加列）。
//! - 人在主会话说的话照旧排队（发言权被这一轮攥着，收场时照常送，E48 的机制不动）。
//!   汇报轮经正常说话路径，主会话对它的回话走「人说话」轮次的既有链；话术写明这一轮
//!   只是汇报、不许开新批次 / 改方案 / 交动作。
//! - 主会话没回成（超时 / 失败，超时口径沿用处置轮的 `dispatch_timeout_secs`）：兜底挂
//!   在巡检上（[`Self::check_completion_fallbacks`]）——发起超过超时窗还没收场的汇报，
//!   看主会话回话没：回了，写一笔收场事件（[`COMPLETION_SETTLED_EVENT`]，按发起时刻
//!   去重）不再判定；没回（或引子没送出去），先把收场事件写进时间线，再把保底摘要作为
//!   一条普通消息落进对话（不固定、不飘；归属以「任务简报」开头自标识，读的人一眼可见
//!   不是用户自己打的——气泡角标的视觉区分留决策清单）。不重试到死。
//! - 汇报那一轮的消息照「内部提示词」的话术纪律：正文只存话术目录
//!   （`resources/prompts/task-completion-report.md`，登记 `internal_prompts`），标记对
//!   与剥离分支已登记（v1 时期落盘的历史消息照样剥得净）。

use serde::Serialize;

use super::model::{Step, StepStatus, StopBy, StopKind, StopNote, Task};
use super::prompt_render;
use crate::agent::internal_prompts;

/// 「任务已完成并汇报过」的时间线事件种类：触发一次的判定依据（发送前先写——与停住转告
/// 同款防重）。`data` 带保底摘要（跨端 snake_case）；批次11 起前端不再消费（卡片退役），
/// 只作排查凭据。
pub(crate) const COMPLETION_REPORTED_EVENT: &str = "task_completion_reported";

/// 「完成汇报已收场」的时间线事件种类（批次11）：主会话回话成了（不再判定）或兜底小结
/// 已落进对话，`data` 带对应的发起时刻（`reported_at`）——同一笔汇报只收场一次。
pub(crate) const COMPLETION_SETTLED_EVENT: &str = "task_completion_settled";

/// 引子消息的标识开头（批次11）：hub 落进主会话的「任务已完成」消息以它开头，回放剥离后
/// 用户气泡上人看得到——读的人一眼可见这不是用户自己打的话（气泡角标的视觉区分留决策
/// 清单），兜底判定也靠它定位引子。
pub(crate) const COMPLETION_BRIEF_MARK: &str = "【任务简报】";

/// 「停下等人已请主会话说明过」的时间线事件种类（批次08 第 4 件）：同一个停住事件只问一次
/// 的去重依据（data 带 step_at —— 停下时刻），也是排查里「这次停有没有转告过主会话」的凭据。
pub(crate) const STOP_REPORTED_EVENT: &str = "task_stop_reported";

/// 一步的事实（跨端 snake_case；进引子消息的事实行与事件 `data`，不再有前端镜像——
/// 卡片退役后前端不读汇报事件，批次11）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CompletionStepSummary {
    pub position: u32,
    pub title: String,
    /// 执行者（步骤没指定的用任务默认的；档案行上空就是空，前端回退到任务默认）。
    pub agent_id: Option<String>,
    /// 这一步实际用的模型（`queries::get_task` 算的那一份：会话锁定 > 步骤指定 > 任务定格）。
    pub agent_model: Option<String>,
    /// 步骤状态（落库名，如 `completed`；产品的中文名由前端标签层给）。
    pub status: String,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    /// 起止都齐才算得出。
    pub duration_secs: Option<i64>,
    /// 产出提交号（有则带）：档案的步骤行上没有现成来源，当前恒空（E-draft-report 的
    /// 「是否带提交号」，04 里登记建议与归属）。
    pub commit: Option<String>,
    /// 跳过 / 失败说明：失败带错误原文、跳过带「停下的说明」（都有则带，截断在后端）。
    pub note: Option<String>,
}

/// 一份任务的完成摘要（保底事实；跨端 snake_case）。批次11 起不再有卡片读它——它进
/// 汇报事件的 `data`（排查凭据）与引子消息的事实行，字段集不变。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CompletionSummary {
    pub task_id: String,
    pub task_title: String,
    /// 任务目标（分派者话术同源的那句，帮助主会话把汇报说在点上）。
    pub goal: String,
    /// 任务跑过几批（步骤上的最大批次号；安排下一批一次就 +1）。
    pub batch_count: u32,
    pub steps: Vec<CompletionStepSummary>,
    pub finished_at: i64,
}

/// 说明截断的长度：失败原因 / 跳过说明进摘要行，长了没人在读。
const NOTE_MAX_CHARS: usize = 200;

fn note_of(step: &Step) -> Option<String> {
    let raw = match step.status {
        StepStatus::Failed => step.error.as_deref()?.trim(),
        StepStatus::Skipped => step
            .stop_note
            .as_ref()
            .map(|note| note.text.as_str())
            .unwrap_or_default()
            .trim(),
        _ => return None,
    };
    if raw.is_empty() {
        return None;
    }
    Some(super::model::truncate_chars(raw, NOTE_MAX_CHARS))
}

/// 保底摘要（纯函数，单测直接测它）：每步标题、执行者与模型、状态、起止耗时、
/// 跳过 / 失败说明；共几批。按步骤次序排。
pub(crate) fn completion_summary_of(task: &Task, steps: &[Step], now: i64) -> CompletionSummary {
    let mut rows: Vec<&Step> = steps.iter().collect();
    rows.sort_by_key(|s| (s.position, s.id.clone()));
    let batch_count = steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let out = rows
        .into_iter()
        .map(|step| CompletionStepSummary {
            position: step.position,
            title: step.title.clone(),
            agent_id: step.agent_id.clone(),
            agent_model: step
                .executor_model
                .as_ref()
                .map(|m| m.model.clone())
                .or_else(|| step.model.clone()),
            status: step.status.as_str().to_string(),
            started_at: step.started_at,
            finished_at: step.finished_at,
            duration_secs: match (step.started_at, step.finished_at) {
                (Some(started), Some(finished)) => {
                    Some((finished.saturating_sub(started)).max(0) / 1000)
                }
                _ => None,
            },
            commit: None,
            note: note_of(step),
        })
        .collect();
    CompletionSummary {
        task_id: task.id.clone(),
        task_title: task.title.clone(),
        goal: task.goal.clone(),
        batch_count,
        steps: out,
        finished_at: now,
    }
}

/// 摘要的事实行（进话术的 `{{summary}}`；模型的词用产品的叫法，主会话照着说不容易走样）。
pub(crate) fn summary_lines_of(summary: &CompletionSummary) -> String {
    let mut lines = String::new();
    for step in &summary.steps {
        let agent = step
            .agent_id
            .as_deref()
            .unwrap_or(&summary_task_default_agent_placeholder())
            .to_string();
        let mut line = format!(
            "- 步骤 {}「{}」· 执行者 {}",
            step.position, step.title, agent
        );
        if let Some(model) = &step.agent_model {
            line.push_str(&format!("（模型 {model}）"));
        }
        line.push_str(&format!(
            " · {}",
            StepStatus::parse(&step.status)
                .map(|s| s.label().to_string())
                .unwrap_or_else(|| step.status.clone())
        ));
        if let Some(secs) = step.duration_secs {
            line.push_str(&format!("，用时 {}", human_duration(secs)));
        }
        if let Some(note) = &step.note {
            line.push_str(&format!("：{note}"));
        }
        lines.push_str(&line);
        lines.push('\n');
    }
    lines.push_str(&format!("共 {} 批。", summary.batch_count));
    lines
}

fn summary_task_default_agent_placeholder() -> String {
    "任务默认".to_string()
}

/// 秒数的人话（摘要行用；小时以上按小时，分钟以上按分钟）。
fn human_duration(secs: i64) -> String {
    if secs >= 3600 {
        format!("{} 小时 {} 分", secs / 3600, (secs % 3600) / 60)
    } else if secs >= 60 {
        format!("{} 分 {} 秒", secs / 60, secs % 60)
    } else {
        format!("{secs} 秒")
    }
}

/// 汇报消息（批次11）：引子（任务已完成 + 保底摘要事实行）+ 话术块（汇报要求，整段包标记
/// 对走后缀位，回放剥离后用户气泡只剩引子）。经「用户在主会话里说话」的正常路径送进主会话，
/// 主会话的回话就是对话流里一条普通的助手消息。
pub(crate) fn completion_report_message(summary: &CompletionSummary) -> String {
    let body = prompt_render::render(&internal_prompts::PROMPT_TASK_COMPLETION_REPORT, &[], &[]);
    format!(
        "{}任务「{}」已完成：\n\n{}\n\n{}\n{}\n{}",
        COMPLETION_BRIEF_MARK,
        summary.task_title,
        summary_lines_of(summary),
        internal_prompts::TASK_COMPLETION_OPEN,
        body,
        internal_prompts::TASK_COMPLETION_CLOSE
    )
}

/// 兜底消息（批次11）：主会话没回成时，把保底摘要作为一条普通消息落进对话——不固定、
/// 不飘；归属以「任务简报」开头自标识（见 [`COMPLETION_BRIEF_MARK`]）。不带话术块：
/// 不再要求主会话做事。
pub(crate) fn completion_fallback_message(summary: &CompletionSummary) -> String {
    format!(
        "{}主会话没回成，小结如下：\n\n{}",
        COMPLETION_BRIEF_MARK,
        summary_lines_of(summary)
    )
}

/// 兜底判定的事实（纯函数）：最后一条带「任务简报」标识的用户消息（引子）之后，有没有
/// 助手说过话。引子不在（发送失败）算没回。
pub(crate) fn lead_reply_after_brief(messages: &[crate::session::Message]) -> bool {
    use crate::session::ContentBlock;
    let brief_at = messages.iter().rposition(|m| {
        m.role == "user"
            && m.content
                .iter()
                .any(|b| matches!(b, ContentBlock::Text { text, .. } if text.contains(COMPLETION_BRIEF_MARK)))
    });
    let Some(brief_at) = brief_at else {
        return false;
    };
    messages[brief_at + 1..].iter().any(|m| {
        m.role == "assistant"
            && m.content
                .iter()
                .any(|b| matches!(b, ContentBlock::Text { text, .. } if !text.trim().is_empty()))
    })
}

// ── 停下等人时的主会话说明（批次08 第 4 件）────────────────────────────────

/// hub 替用户落在主会话里的那条转告：引子句（系统事实，stop_note 文本，不带建议句式——
/// 用户原话要求去掉建议句式的浮条）+ 后缀话术块（给主会话的说明要求，回放剥掉）。
/// 发送走「用户在主会话里说话」的正常路径（`send_lead_messages` → 接入层的人说话链），
/// 主会话的回答是一轮普通轮次，自然落在对话里——不再飘在胶囊上方。
pub(crate) fn stopped_report_message(
    step_position: u32,
    step_title: &str,
    stop_note: &StopNote,
) -> String {
    let position = format!("步骤 {}", step_position);
    let body = prompt_render::render(
        &internal_prompts::PROMPT_TASK_STOPPED_REPORT,
        &[("has_suggestion", stop_note.suggestion.is_some())],
        &[
            ("step_position", position.as_str()),
            ("step_title", step_title),
            ("stop_text", stop_note.text.as_str()),
            (
                "stop_suggestion",
                stop_note.suggestion.as_deref().unwrap_or(""),
            ),
        ],
    );
    format!(
        "{}\n\n{}\n{}\n{}",
        stop_note.text,
        internal_prompts::TASK_STOPPED_REPORT_OPEN,
        body,
        internal_prompts::TASK_STOPPED_REPORT_CLOSE
    )
}

// ── 引擎方法 ────────────────────────────────────────────────────────────

use std::sync::Arc;

use super::service::CommandCenterService;

impl CommandCenterService {
    /// 巡检里的一步：找出该做完成汇报的任务，各起一个后台任务去汇报。
    /// 找不到候选就什么都不做（大部分任务的绝大部分巡检都停在这里）。
    pub(super) async fn check_completion_reports(self: &Arc<Self>) {
        // D28 甲（批次11）：候选带「完成时刻 ≥ 上线时点」的界——升级前就已 Done 的存量不补发。
        // 时点首次取的时候写一次（`store.rs` 的 `completion_report_since`），之后不变。
        let now = self.now();
        let candidates = match self
            .db(move |s| {
                let since = s.completion_report_since(now)?;
                s.completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            })
            .await
        {
            Ok(ids) => ids,
            Err(e) => {
                self.record_error(format!("完成汇报候选查询失败：{e}"));
                return;
            }
        };
        for task_id in candidates {
            // 同一轮应用生命周期里只发起一次：汇报那几分钟里巡检不再重复。事件写成功后
            // 库里的判定也翻成假；写事件之前退出的，重启后重新汇报（见模块说明）。
            if !self.lock_rt().completion_reporting.insert(task_id.clone()) {
                continue;
            }
            self.spawn_job(self.clone().run_completion_report(task_id));
        }
    }

    /// 生成保底摘要 → 先写去重事件（发送前写，防巡检重复发起）→ 把「任务已完成」连同摘要
    /// 的事实行作为一条普通消息经正常说话路径送进主会话，主会话用它正常的回话汇报一次
    /// （批次11：回话就是对话流里一条普通助手消息，不再有尾部卡片）。任务在此期间被删 /
    /// 取消：不送、清内存标记。
    pub(super) async fn run_completion_report(self: Arc<Self>, task_id: String) {
        let detail = match self.get_task(&task_id) {
            Ok(detail) => detail,
            Err(e) => {
                // 任务已被删除（或档案库读不成）：不汇报，放行下一个。
                self.record_error(format!("完成汇报读不到任务 {task_id}：{e}"));
                self.lock_rt().completion_reporting.remove(&task_id);
                return;
            }
        };
        if detail.task.status != super::model::TaskStatus::Done {
            // 巡检发现它到汇报这一刻之间任务又被动了（重新分派回 Active 之类）：
            // 不送也不写事件——下一次它再完成时候选判定还会选中它。
            self.lock_rt().completion_reporting.remove(&task_id);
            return;
        }
        let summary = completion_summary_of(&detail.task, &detail.steps, self.now());
        // 先写去重事件再发送（同停住转告）：发送失败只丢这一次汇报、不重试到死；写不进去
        // （档案库这一刻写不了）就放行重试——下一轮巡检还会选中它（内存标记这里清掉）。
        let event = super::model::NewEvent::new(
            &task_id,
            None,
            COMPLETION_REPORTED_EVENT,
            "任务完成，已请主会话汇报".to_string(),
            Some(
                serde_json::json!({ "summary": summary })
            ),
            self.now(),
        );
        if let Err(e) = self.push_event(event).await {
            self.record_error(format!("写完成汇报的事件失败（{task_id}）：{e}"));
            self.lock_rt().completion_reporting.remove(&task_id);
            return;
        }
        let message = completion_report_message(&summary);
        self.send_lead_messages(&task_id, vec![message]);
        self.lock_rt().completion_reporting.remove(&task_id);
        self.task_changed(&task_id);
    }

    /// 巡检里的一步（批次11）：发起后超过汇报轮超时窗还没收场的汇报，看主会话回话没——
    /// 回了写一笔收场事件不再判定；没回，先写收场事件（按发起时刻去重）再把保底摘要作为
    /// 一条普通消息落进对话。候选一般没有。
    pub(super) async fn check_completion_fallbacks(self: &Arc<Self>) {
        let timeout_ms = (self.settings().dispatch_timeout_secs as i64) * 1000;
        let now = self.now();
        let candidates = match self
            .db(move |s| {
                s.completion_fallback_candidates(
                    COMPLETION_REPORTED_EVENT,
                    COMPLETION_SETTLED_EVENT,
                    timeout_ms,
                    now,
                )
            })
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                self.record_error(format!("兜底候选查询失败：{e}"));
                return;
            }
        };
        for (task_id, reported_at) in candidates {
            self.spawn_job(self.clone().run_completion_fallback(task_id, reported_at));
        }
    }

    /// 一笔超时未收场的汇报的兜底：主会话回了话就只写收场事件（对话里已有它的回话，
    /// 不再打扰）；没回（或引子没送出去），先写收场事件再落兜底消息——先写后发与停住
    /// 转告同款，防巡检重复落话；发送失败只丢这一次。
    pub(super) async fn run_completion_fallback(self: Arc<Self>, task_id: String, reported_at: i64) {
        let detail = match self.get_task(&task_id) {
            Ok(detail) => detail,
            Err(e) => {
                self.record_error(format!("完成汇报兜底读不到任务 {task_id}：{e}"));
                return;
            }
        };
        if detail.task.status != super::model::TaskStatus::Done {
            return;
        }
        let replied = self.lead_replied_to_completion(&detail.task).await;
        if replied {
            let event = super::model::NewEvent::new(
                &task_id,
                None,
                COMPLETION_SETTLED_EVENT,
                "汇报已收场：主会话回了话".to_string(),
                Some(serde_json::json!({ "reported_at": reported_at, "replied": true })),
                self.now(),
            );
            // 写不进就算了：下一轮再判一次（读会话是轻的）。
            let _ = self.push_event(event).await;
            return;
        }
        let summary = completion_summary_of(&detail.task, &detail.steps, self.now());
        let event = super::model::NewEvent::new(
            &task_id,
            None,
            COMPLETION_SETTLED_EVENT,
            "汇报收场：没回成已落小结".to_string(),
            Some(serde_json::json!({ "reported_at": reported_at, "replied": false })),
            self.now(),
        );
        if self.push_event(event).await.is_err() {
            return;
        }
        let message = completion_fallback_message(&summary);
        self.send_lead_messages(&task_id, vec![message]);
        self.task_changed(&task_id);
    }

    /// 主会话对完成汇报的引子回话没有（兜底判定）：会话里最后一条「任务简报」引子之后，
    /// 主会话有没有说过话。引子找不到（发送失败 / 会话读不出）按没回成算——兜底小结
    /// 本身含摘要事实，落了它对话里就有汇报。
    async fn lead_replied_to_completion(&self, task: &super::model::Task) -> bool {
        let Some(session_id) = task.dispatcher_session_id.as_deref() else {
            return false;
        };
        let Some(reader) = self.session_reader() else {
            return false;
        };
        let agent_id = task.dispatcher_agent_id.clone();
        let encoded = self.lead_workspace().project_encoded;
        let session_id = session_id.to_string();
        let read = tokio::task::spawn_blocking(move || reader(&agent_id, &encoded, &session_id))
            .await;
        let messages = match read {
            Ok(Ok(messages)) => messages,
            _ => return false,
        };
        lead_reply_after_brief(&messages)
    }

    /// 巡检里的一步：找出该请主会话说明「为什么停」的任务（批次08 第 4 件），各起一个后台任务
    /// 去落话。候选一般没有。
    pub(super) async fn check_stop_reports(self: &Arc<Self>) {
        let candidates = match self
            .db(move |s| s.stop_report_candidates(STOP_REPORTED_EVENT))
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                self.record_error(format!("停住说明候选查询失败：{e}"));
                return;
            }
        };
        // 同一任务只落一句（取停下最晚的那条说明）：几步同时挂着说明时，主会话一口气把情况说清。
        let mut latest: std::collections::HashMap<String, (i64, String, String, Option<String>, String, u32, String)> =
            std::collections::HashMap::new();
        for (task_id, at, kind, text, suggestion, by, position, title) in candidates {
            let entry = latest.entry(task_id);
            match entry {
                std::collections::hash_map::Entry::Vacant(v) => {
                    v.insert((at, kind, text, suggestion, by, position, title));
                }
                std::collections::hash_map::Entry::Occupied(mut o) => {
                    if o.get().0 < at {
                        o.insert((at, kind, text, suggestion, by, position, title));
                    }
                }
            }
        }
        for (task_id, row) in latest {
            // 先写去重事件再发：防巡检重复落话（发送失败只丢这一次转告，下次新的停下再问）。
            let data = serde_json::json!({ "step_at": row.0 });
            let event = super::model::NewEvent::new(
                &task_id,
                None,
                STOP_REPORTED_EVENT,
                "已请主会话说明停住情况".to_string(),
                Some(data),
                self.now(),
            );
            if self.push_event(event).await.is_err() {
                continue;
            }
            self.spawn_job(self.clone().run_stop_report(task_id, row));
        }
    }

    /// 把停住的情况落进主会话的对话：组装转告消息（引子句 + 后缀话术块），按「用户在主会话里
    /// 说话」的正常路径送出——主会话的回答是普通轮次，自然落在对话里。发送前再确认情况没变
    /// （说明还挂着、任务还在「需要你处理」、没有在跑的步骤）；变了就不打扰。
    pub(super) async fn run_stop_report(
        self: Arc<Self>,
        task_id: String,
        row: (i64, String, String, Option<String>, String, u32, String),
    ) {
        let (stop_at, stop_kind, stop_text, stop_suggestion, stop_by, position, title) = row;
        let detail = match self.get_task(&task_id) {
            Ok(detail) => detail,
            Err(e) => {
                self.record_error(format!("停住说明读不到任务 {task_id}：{e}"));
                return;
            }
        };
        if detail.task.status != super::model::TaskStatus::Attention
            || detail.steps.iter().any(|s| s.status == StepStatus::Running)
            || !detail.steps.iter().any(|s| {
                s.position == position && s.title == title && s.stop_note.is_some()
            })
        {
            return;
        }
        let note = StopNote {
            kind: StopKind::parse(&stop_kind).unwrap_or(StopKind::TurnError),
            text: stop_text,
            suggestion: stop_suggestion,
            by: StopBy::parse(&stop_by).unwrap_or(StopBy::System),
            at: stop_at,
        };
        let message = stopped_report_message(position, &title, &note);
        self.send_lead_messages(&task_id, vec![message]);
        self.task_changed(&task_id);
    }
}
