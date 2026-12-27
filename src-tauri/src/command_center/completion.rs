//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节；批次11 改形态，批次13 收口）。
//!
//! 任务**每一次**进入 `TaskStatus::Done`（`derive_task_status` 由步骤推得、`refresh_task_status`
//! 写进档案库）、至少跑过一个步骤、且是**这次运行里**完成的（完成时刻不早于这次运行接管档案的
//! 时刻 [`CommandCenterService::resumed_at`]，批次13）时各触发**一次**（v0.10.3 需求24：加批
//! 重开再完成也再汇报，用户 2026-12-24「为何第一批发了，后面的就没发」；同一次完成不重报）：hub 把「任务已完成」连同
//! 保底摘要的事实行（[`completion_summary_of`]，确定性、不依赖模型）作为**一条普通消息**经
//! 「用户在主会话里说话」的正常路径（`send_lead_messages`，与停住转告同一条路）送进主会话，
//! 汇报要求话术包在 `<JISHU-TASK-COMPLETION-REPORT>` 标记对里附在同一条消息的后缀位（按注入
//! 硬边界，禁止前缀；回放剥离链剥掉后用户气泡只剩引子），主智能体用它正常的回话汇报一次——
//! **这条回话就是对话流里一条普通的助手消息**，不再有固定在消息列尾部的汇报卡片。
//!
//! - 「已汇报」记在时间线事件里（[`COMPLETION_REPORTED_EVENT`]，`data` 是跨端 snake_case
//!   结构 [`CompletionReportData`]，前端 `features/command-center/completion.ts` 镜像）——
//!   **不升档案库版本、不加列**（02 的 25.1）。
//! - 触发判定每轮巡检查一次（`store.rs` 的 `completion_report_candidates`：已完成、没归档、
//!   跑过至少一步、该任务最近一条汇报事件早于这次的完成时刻 `finished_at`、这次运行里完成的）；
//!   同一轮应用生命周期里正在汇报的任务记在内存（`Runtime::completion_reporting`）——汇报那几分钟里
//!   巡检不重复发起。事件写在完成之后，它的 `at` ≥ 这次的 `finished_at`，所以同一次完成
//!   永不重报（事件写成成功后判定天然为假），重开应用、重新读库都不再触发；任务加批重开、
//!   再完成时 `finished_at` 是新时刻，旧事件不再挡——第二次完成也汇报（需求24）。
//!   **应用启动以后不自动去问主会话**（批次13，用户 2026-12-21：「启动没完成的任务、失败的任务
//!   不要重新执行了」）——上一次运行里完成、没来得及汇报的不补发。
//! - 汇报那一轮的消息照「引擎请模型做事」的话术纪律：正文只存话术目录
//!   （`resources/prompts/task-completion-report.md`，登记 `internal_prompts`），按注入硬边界
//!   （架构文档「注入与标记的硬边界」）包上 `<JISHU-TASK-COMPLETION-REPORT>` 标记对走在消息的
//!   后缀位（不做前缀），登记进回放剥离链——回放剥掉后用户气泡只剩引子【任务简报】…。
//! - 汇报是只读的：话术写明不许开新批次、不许改方案；这一轮的回复也不进动作执行链——
//!   引擎自己问的轮次不经 `finish_lead_reply`（见 `service/absorb.rs` 的「引擎自己问它的轮次
//!   用不上动作」），工具那头在这种轮次里本来就回绝。人在主会话说的话照旧排队
//!   （发言权被这一轮攥着，收场时照常送，E48 的机制不动）。
//! - 主会话没回成（超时 / 失败）：不重试到死——事件已写，不再触发。引子本身就带着小结
//!   （任务已完成 + 每步的事实行），对话里看得到；**不再另落一份「没回成」的兜底小结**（批次13
//!   去掉了批次11 的兜底：它把同一段摘要再发一遍、还多一次模型调用，2026-12-21 晚启动时对
//!   74 个旧任务重复发起过 563 条消息）。超时口径沿用处置轮的既有设置（`dispatch_timeout_secs`）。

use serde::Serialize;

use super::model::{Step, StepStatus, StopBy, StopKind, StopNote, Task};
use super::prompt_render;
use super::LeadMessageKind;
use crate::agent::internal_prompts;

/// 「任务已完成并汇报过」的时间线事件种类：触发一次的判定依据（发送前先写——与停住转告
/// 同款防重）。`data` 带保底摘要（跨端 snake_case）；批次11 起前端不再消费（卡片退役），
/// 只作排查凭据。
pub(crate) const COMPLETION_REPORTED_EVENT: &str = "task_completion_reported";

/// 引子消息的标识开头（批次11）：hub 落进主会话的「任务已完成」消息以它开头，回放剥离后
/// 用户气泡上人看得到——读的人一眼可见这不是用户自己打的话（气泡角标的视觉区分留决策
/// 清单）。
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
/// 主会话的回话就是对话流里一条普通的助手消息。主会话没回成时对话里留下的就是这条引子——
/// 它自带小结，不再另落一份（批次13）。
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
    ///
    /// 只汇报这次运行里完成的任务（批次13）：候选带「完成时刻 ≥ 这次运行接管档案的时刻」的界——
    /// 应用启动以后不自动去问主会话，上一次运行里完成的、没来得及汇报的一律不补发。
    pub(super) async fn check_completion_reports(self: &Arc<Self>) {
        let since = self.resumed_at();
        let candidates = match self
            .db(move |s| s.completion_report_candidates(COMPLETION_REPORTED_EVENT, since))
            .await
        {
            Ok(ids) => ids,
            Err(e) => {
                self.record_error(format!("完成汇报候选查询失败：{e}"));
                return;
            }
        };
        for task_id in candidates {
            log::info!("[command-center] completion: 任务 {task_id} 本次完成未汇报，发起");
            // 同一轮应用生命周期里只发起一次：汇报那几分钟里巡检不再重复。事件写成功后
            // 库里的判定也翻成假；写事件之前退出的，这次运行里不再汇报（引子没送出去）。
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
            log::info!(
                "[command-center] completion: 任务 {task_id} 汇报前状态已变（{}），不送",
                detail.task.status.label()
            );
            self.lock_rt().completion_reporting.remove(&task_id);
            return;
        }
        let summary = completion_summary_of(&detail.task, &detail.steps, self.now());
        // 「第几次完成的汇报」——诊断数据，只是条 COUNT；查不到就报 0，不影响主流程。
        let prior_reports = {
            let task_id = task_id.clone();
            self.db(move |s| s.count_task_events_of_kind(&task_id, COMPLETION_REPORTED_EVENT))
                .await
                .unwrap_or(0)
        };
        // 先写去重事件再发送（同停住转告）：发送失败只丢这一次汇报、不重试到死；写不进去
        // （档案库这一刻写不了）就放行重试——下一轮巡检还会选中它（内存标记这里清掉）。
        let event = super::model::NewEvent::new(
            &task_id,
            None,
            COMPLETION_REPORTED_EVENT,
            "任务完成，已请主会话汇报".to_string(),
            Some(serde_json::json!({ "summary": summary })),
            self.now(),
        );
        if let Err(e) = self.push_event(event).await {
            self.record_error(format!("写完成汇报的事件失败（{task_id}）：{e}"));
            self.lock_rt().completion_reporting.remove(&task_id);
            return;
        }
        let message = completion_report_message(&summary);
        self.send_lead_messages(&task_id, LeadMessageKind::CompletionReport, vec![message]);
        log::info!(
            "[command-center] completion: 任务 {task_id} 汇报已送主会话（第 {} 次，finished_at={:?}）",
            prior_reports + 1,
            detail.task.finished_at
        );
        self.lock_rt().completion_reporting.remove(&task_id);
        self.task_changed(&task_id);
    }

    /// 巡检里的一步：找出该请主会话说明「为什么停」的任务（批次08 第 4 件），各起一个后台任务
    /// 去落话。候选一般没有。
    pub(super) async fn check_stop_reports(self: &Arc<Self>) {
        // 批次13：只对这次运行里新停下的发起；应用重启打断的只标红点，不请主会话。
        let since = self.resumed_at();
        let candidates = match self
            .db(move |s| s.stop_report_candidates(STOP_REPORTED_EVENT, since))
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                self.record_error(format!("停住说明候选查询失败：{e}"));
                return;
            }
        };
        // 同一任务只落一句（取停下最晚的那条说明）：几步同时挂着说明时，主会话一口气把情况说清。
        // （只要任务名单：真正的「查 + 写去重事件」挪进了 [`Self::claim_stop_report`]，
        // 与处置轮发起前的编排先到先得。）
        let mut tasks: std::collections::HashSet<String> = std::collections::HashSet::new();
        for (task_id, ..) in candidates {
            tasks.insert(task_id);
        }
        for task_id in tasks {
            // 先写去重事件再发：防巡检重复落话（发送失败只丢这一次转告，下次新的停下再问）。
            // 事件写在认领内完成（P-1 修复）：处置轮发起前的编排也会认领同一个停住，两边先到
            // 先得，不双发。
            if let Some(row) = self.claim_stop_report(&task_id).await {
                self.spawn_job(self.clone().run_stop_report(task_id, row));
            }
        }
    }

    /// 认领一个停住的转告（v0.10.3 集中测试 P-1 修复的编排件）：互斥内查这个任务此刻还没
    /// 转告过的停住（判据与 [`CommandCenterService::check_stop_reports`] 同源：任务停在
    /// 「需要你处理」、没有在跑的步骤、挂着系统 / 主会话落的说明、这次运行里新停下的、
    /// 还没按「同一停住事件」写过 [`STOP_REPORTED_EVENT`]），有就写去重事件并返回要转告的
    /// 那一行（同一任务取停下最晚的那条说明）；没有（没有待转告的停 / 已经被巡检或处置
    /// 编排抢先认领过）返回 `None`。查 + 写在同一把互斥里：先到的写完事件，后到的查不到，
    /// 同一个停住不会送两遍。
    pub(super) async fn claim_stop_report(
        &self,
        task_id: &str,
    ) -> Option<(i64, String, String, Option<String>, String, u32, String)> {
        let _guard = self.stop_report_claim.lock().await;
        let since = self.resumed_at();
        let wanted = task_id.to_string();
        let rows = self
            .db(move |s| s.stop_report_candidates(STOP_REPORTED_EVENT, since))
            .await
            .ok()?;
        let row = rows
            .into_iter()
            .filter(|(id, ..)| id == &wanted)
            .max_by_key(|(_, at, ..)| *at)
            .map(|(_, at, kind, text, suggestion, by, position, title)| {
                (at, kind, text, suggestion, by, position, title)
            })?;
        let data = serde_json::json!({ "step_at": row.0 });
        let event = super::model::NewEvent::new(
            task_id,
            None,
            STOP_REPORTED_EVENT,
            "已请主会话说明停住情况".to_string(),
            Some(data),
            self.now(),
        );
        self.push_event(event).await.ok()?;
        Some(row)
    }

    /// 处置轮发起前把停住的转告先排上（v0.10.3 集中测试 P-1 修复）：处置轮是「等用户」的
    /// 轮次——分派者出提问卡一挂就是几十分钟（[`ASK_WAIT_SLICES`] 片 × 分派者超时）——
    /// 转告的送话若排在它后面（抢不到发言权），主会话几分钟内看不到「为什么停」
    /// （2026-12-26 集中测试 LR-2 抓到：停下等人 2 分钟，主会话没有转告，会话文件只剩
    /// 处置轮的考卷与一张没人答的提问卡）。这里认领（写去重事件）→ 先把任务的发言权拿到手
    /// （[`Self::begin_lead_turn_gated`]：锁 + 「请主会话」的全局名额一起攢；这一步先于处置
    /// 考卷的 lock()，锁队列的先后就定了）→ 记预拿、送话（接入层的送话调
    /// begin_lead_turn_gated 时复用攢着的锁，见 `service/lead_session.rs`）。返回是否排上
    /// （没有待转告的停 / 被巡检抢先认领 / 没有分派者会话号 / 拿不到发言权都算没排上），
    /// 调用方照旧直接发处置考卷，不拦处置。
    pub(super) async fn relay_stop_report_before_handle(self: &Arc<Self>, task_id: &str) -> bool {
        let Some(row) = self.claim_stop_report(task_id).await else {
            return false;
        };
        log::info!("[command-center] {task_id} 转告先送（P-1 编排）");
        let wanted = task_id.to_string();
        let session = {
            let id = wanted.clone();
            self.db(move |s| s.get_task(&id))
                .await
                .ok()
                .and_then(|task| task.dispatcher_session_id)
        };
        let Some(session_id) = session else {
            return false;
        };
        if self.begin_lead_turn_gated(&session_id).await.is_none() {
            return false;
        }
        // 记预拿：接入层的送话（deliver_queued_lead_message）调 begin_lead_turn_gated 时
        // 复用这份攢着的锁（lead_session.rs 的预拿分支）。
        self.lock_rt().lead_turns_preclaimed.insert(wanted.clone());
        let message = self.assemble_stop_report(task_id, row).await;
        let Some(message) = message else {
            // 组装为空（情况变了、不打扰）：这一次本该什么都不发，送话任务不会来接预拿——
            // 马上把锁与名额放手，别让紧跟着的处置考卷白等看门狗的 3 秒（评审 B-33-3）。
            self.drop_preclaimed_turn(&wanted);
            return false;
        };
        // 送话（接入层的发送办法自己起任务做 IO，立刻返回）：后台的送话任务复用上面攢着的
        // 锁，把转告发出去、主会话说明情况的回合收场后锁才放——处置考卷排在后面。
        self.send_lead_messages(task_id, LeadMessageKind::StopReport, vec![message]);
        self.task_changed(task_id);
        // 看门狗：送话任务几毫秒内就会来复用这份锁（取走预拿标记）；万一它没来（测试的假发送
        // 不起后台任务 / 接入层没交发送办法），锁会一直攢着把处置考卷堵死——超时自己放手。
        // 真计时不用 [`Timer`]：测试的假时钟不推，那边的睡会永挂死。放手后处置考卷照发，
        // 转告退化成「丢了这一次」（同巡检路发送失败的口径）。
        let svc = Arc::clone(self);
        let watchdog = wanted.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            if svc.drop_preclaimed_turn(&watchdog) {
                log::info!("[command-center] {watchdog} 转告没接预拿锁，放手");
            }
        });
        true
    }

    /// 预拿的锁与名额一次性放手（评审 B-33-3 抽出共用）：预拿标记清掉 + `lead_turns` 里的
    /// 锁与名额一起 Drop。组装为空的分支（送话任务不会来接预拿）与看门狗（送话没来接）
    /// 走同一条路——放手的语义只有一份。返回是否放了手：没有预拿标记 = 送话任务已接走 /
    /// 已放过，不动（重复放会把别人刚拿的发言权拆掉）。
    pub(super) fn drop_preclaimed_turn(&self, wanted: &str) -> bool {
        if self.lock_rt().lead_turns_preclaimed.remove(wanted) {
            self.release_lead_turn(wanted);
            true
        } else {
            false
        }
    }

    /// 前置检查 + 组装转告消息（v0.10.3 P-1 修复抽出，巡检与处置编排共用）：发送前确认情况
    /// 没变（说明还挂着、任务还在「需要你处理」、没有在跑的步骤）就组装引子句 + 后缀话术块；
    /// 变了就不打扰（`None`）。
    async fn assemble_stop_report(
        &self,
        task_id: &str,
        row: (i64, String, String, Option<String>, String, u32, String),
    ) -> Option<String> {
        let (stop_at, stop_kind, stop_text, stop_suggestion, stop_by, position, title) = row;
        let detail = match self.get_task(task_id) {
            Ok(detail) => detail,
            Err(e) => {
                self.record_error(format!("停住说明读不到任务 {task_id}：{e}"));
                return None;
            }
        };
        if detail.task.status != super::model::TaskStatus::Attention
            || detail.steps.iter().any(|s| s.status == StepStatus::Running)
            || !detail
                .steps
                .iter()
                .any(|s| s.position == position && s.title == title && s.stop_note.is_some())
        {
            return None;
        }
        let note = StopNote {
            kind: StopKind::parse(&stop_kind).unwrap_or(StopKind::TurnError),
            text: stop_text,
            suggestion: stop_suggestion,
            by: StopBy::parse(&stop_by).unwrap_or(StopBy::System),
            at: stop_at,
        };
        Some(stopped_report_message(position, &title, &note))
    }

    /// 把停住的情况落进主会话的对话（巡检路，批次08 第 4 件）：组装转告消息（引子句 +
    /// 后缀话术块），按「用户在主会话里说话」的正常路径送出——主会话的回答是普通轮次，
    /// 自然落在对话里。组装里的前置检查没过（情况变了）就不打扰。
    pub(super) async fn run_stop_report(
        self: Arc<Self>,
        task_id: String,
        row: (i64, String, String, Option<String>, String, u32, String),
    ) {
        if let Some(message) = self.assemble_stop_report(&task_id, row).await {
            self.send_lead_messages(&task_id, LeadMessageKind::StopReport, vec![message]);
            self.task_changed(&task_id);
        } else {
            // 组装为空（情况变了、不打扰）：分支决策落一条 debug，排查「为什么没转告」有迹可循
            //（评审 P1-1：调试打印不入产品代码，观测走日志中心）。
            log::debug!("[command-center] {task_id} 停住转告组装为空（情况已变，不打扰）");
        }
    }
}
