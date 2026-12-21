//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节；用户 2026-12-20 夜：
//! 「目前任务步骤都完成后，主会话没有任何反馈，应该对任务完成情况进行总结与反馈，汇报任务情况」）。
//!
//! 任务**首次**进入 `TaskStatus::Done`（`derive_task_status` 由步骤推得、`refresh_task_status`
//! 写进档案库）且至少跑过一个步骤时触发**一次**：hub 先生成一份确定性结构化摘要作保底
//! （[`completion_summary_of`]，不依赖模型），再复用「问主会话」通道（`launcher.rs` 的
//! `ask_dispatcher_holding`，与处置轮同一条路）给它一回合，要求它用大白话汇报任务情况。
//!
//! - 「已汇报」记在时间线事件里（[`COMPLETION_REPORTED_EVENT`]，`data` 是跨端 snake_case
//!   结构 [`CompletionReportData`]，前端 `features/command-center/completion.ts` 镜像）——
//!   **不升档案库版本、不加列**（02 的 25.1）。
//! - 触发判定每轮巡检查一次（`store.rs` 的 `completion_report_candidates`：已完成、没归档、
//!   跑过至少一步、时间线里还没有汇报事件）；同一轮应用生命周期里正在汇报的任务记在内存
//!   （`Runtime::completion_reporting`）——汇报那几分钟里巡检不重复发起。事件写成功之后
//!   判定天然为假，重开应用、重新读库都不再触发；写事件之前应用退出的话，重启后会重新汇报
//!   一次（自愈，不算重复）。
//! - 汇报那一轮的消息照「引擎请模型做事」的话术纪律：正文只存话术目录
//!   （`resources/prompts/task-completion-report.md`，登记 `internal_prompts`），按注入硬边界
//!   （架构文档「注入与标记的硬边界」）包上 `<JISHU-TASK-COMPLETION-REPORT>` 标记对走在消息的
//!   后缀位（不做前缀），登记进回放剥离链；轮次标记 `LEAD_TURN` 由
//!   `ask_dispatcher_holding` 统一加在开头（那是轮次标记，不是话术注入）。
//! - 汇报是只读的：话术写明不许开新批次、不许改方案；这一轮的回复也不进动作执行链——
//!   引擎自己问的轮次不经 `finish_lead_reply`（见 `service/absorb.rs` 的「引擎自己问它的轮次
//!   用不上动作」），工具那头在这种轮次里本来就回绝。人在主会话说的话照旧排队
//!   （发言权被这一轮攥着，收场时照常送，E48 的机制不动）。
//! - 主会话没回成（超时 / 失败）：卡片显示保底摘要加一句说明（[`FAILED_NOTE`]），不重试到死
//!   ——事件已写，不再触发。超时口径沿用处置轮的既有设置（`dispatch_timeout_secs`）。

use serde::Serialize;

use super::model::{Step, StepStatus, StopBy, StopKind, StopNote, Task};
use super::prompt_render;
use crate::agent::internal_prompts;

/// 「任务已完成并汇报过」的时间线事件种类：触发一次的判定依据，也是前端汇报卡片的数据来源。
pub(crate) const COMPLETION_REPORTED_EVENT: &str = "task_completion_reported";

/// 「停下等人已请主会话说明过」的时间线事件种类（批次08 第 4 件）：同一个停住事件只问一次
/// 的去重依据（data 带 step_at —— 停下时刻），也是排查里「这次停有没有转告过主会话」的凭据。
pub(crate) const STOP_REPORTED_EVENT: &str = "task_stop_reported";

/// 汇报那一轮在 `dispatcher_turns` 里记的种类（与 [`super::model::DispatcherTurn`] 的既有常量同族）。
pub(crate) const COMPLETION_TURN_KIND: &str = "completion_report";

/// 主会话没回成时时间线里的那句说明（前端卡片有同款完整文案键 completion.fallback；
/// 时间线这句从短，详情看卡片）。
pub(crate) const FAILED_NOTE: &str = "主会话没回成，见小结";

/// 一步的事实（跨端 snake_case；前端 `completion.ts` 的 `CompletionStepSummary` 镜像，
/// `cross-boundary-contract` 锚定）。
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

/// 一份任务的完成摘要（保底事实；跨端 snake_case，前端 `completion.ts` 镜像）。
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

/// 汇报事件的 `data`（跨端 snake_case，前端 `completion.ts` 镜像）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CompletionReportData {
    pub summary: CompletionSummary,
    /// 主会话的话（剥掉动作块之后的纯文本）；没回成（超时 / 失败）为空。
    pub report: Option<String>,
    /// 主会话这一轮回成了没有。假 = 前端显示保底摘要加 [`FAILED_NOTE`] 那句说明。
    pub ok: bool,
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

/// 汇报那一轮的消息（话术渲染整段包标记对；调用方再交给 `ask_dispatcher_holding` 包轮次标记）。
/// 考卷只带三样：任务标题与目标、保底摘要、汇报要求（话术正文）。要它用大白话、
/// 不许开新批次 / 改方案的话术都在模板文件里。
pub(crate) fn completion_report_prompt(summary: &CompletionSummary) -> String {
    let body = prompt_render::render(
        &internal_prompts::PROMPT_TASK_COMPLETION_REPORT,
        &[],
        &[
            ("task_title", summary.task_title.as_str()),
            ("goal", summary.goal.as_str()),
            ("summary", &summary_lines_of(summary)),
        ],
    );
    format!(
        "{}\n{}\n{}",
        internal_prompts::TASK_COMPLETION_OPEN,
        body,
        internal_prompts::TASK_COMPLETION_CLOSE
    )
}

/// 主会话的话（剥掉动作块——它在这轮里交动作不生效，卡片也不该把动作块原文端给人看）。
/// 围栏是从 `` ```jishu-action `` 到下一个 `` ``` `` 的整段；围栏没收尾（写到结尾就停了）也一并弃掉。
pub(crate) fn report_text_of(reply: &str) -> String {
    let mut out = String::with_capacity(reply.len());
    let mut rest = reply;
    while let Some(start) = rest.find("```jishu-action") {
        out.push_str(&rest[..start]);
        let after = &rest[start + "```jishu-action".len()..];
        match after.find("```") {
            Some(end) => rest = &after[end + 3..],
            None => rest = "",
        }
    }
    out.push_str(rest);
    out.trim().to_string()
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

    /// 生成保底摘要 → 问主会话一回合 → 把结果（主会话的话或失败说明）连摘要写进时间线事件，
    /// 通知界面画卡。任务在此期间被删 / 取消：不再打扰主会话，内存标记照常清掉。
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
        let now = self.now();
        let summary = completion_summary_of(&detail.task, &detail.steps, now);
        let prompt = completion_report_prompt(&summary);
        let outcome = if detail.task.status == super::model::TaskStatus::Done {
            self.ask_dispatcher(&detail.task, COMPLETION_TURN_KIND, None, prompt)
                .await
        } else {
            // 巡检发现它到汇报完成那几毫秒之间任务又被动了（重新分派回 Active 之类）：
            // 不汇报，也不写事件——下一次它再完成时候选判定还会选中它。
            self.lock_rt().completion_reporting.remove(&task_id);
            return;
        };
        let (report, ok) = match outcome {
            Ok(text) => {
                let clean = report_text_of(&text);
                (
                    (!clean.is_empty()).then_some(clean),
                    true,
                )
            }
            Err(_) => (None, false),
        };
        let now = self.now();
        let mut summary = summary;
        summary.finished_at = now;
        let data = CompletionReportData {
            summary: summary.clone(),
            report,
            ok,
        };
        let text = if ok {
            // 时间线一行人话；结论全文在前端卡片（事件 data）。报错文案可短、说明在卡片。
            format!(
                "主会话汇报：{}",
                super::model::truncate_chars(
                    data.report.as_deref().unwrap_or_default(),
                    300
                )
            )
        } else {
            format!("任务已完成。{FAILED_NOTE}")
        };
        let event = super::model::NewEvent::new(
            &task_id,
            None,
            COMPLETION_REPORTED_EVENT,
            text,
            Some(serde_json::to_value(&data).unwrap_or(serde_json::Value::Null)),
            now,
        );
        // 事件写不进去（档案库这一刻写不了）：放行重试——下一轮巡检还会选中它（内存标记这里清掉）。
        match self.push_event(event).await {
            Ok(_) => {}
            Err(e) => {
                self.record_error(format!("写完成汇报的事件失败（{task_id}）：{e}"));
            }
        }
        self.lock_rt().completion_reporting.remove(&task_id);
        self.task_changed(&task_id);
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
