//! 「看一步」（v0.10.2 需求15 批次02，02 的 14.2，E40）：主会话主动要看的现场。
//!
//! `jishu_action {type: "look"}`：给一步的步骤号（或不给，看整个任务），回给它的就是内容本身
//! （回执即内容）。数据都来自档案库（时间线、步骤行）；读执行者的会话走界面上打开步骤会话的
//! 同一条读法（`registry.require_agent(agent_id)?.get_session_messages(session_id, encoded)`，
//! `artifacts.rs` 的 `collect_step_calls` 是现成范例）——只取最后几条，不读工具的完整输出。

use super::model::*;
use super::service::CommandCenterService;

/// 「看一步」给主会话看的时间线条数上限。
pub(crate) const LOOK_EVENT_LINES: usize = 10;

impl CommandCenterService {
    /// 看一步（`step` 是步骤序号 / id；不给看整个任务）。回执就是这段内容。
    pub(crate) async fn look_step(
        &self,
        task_id: &str,
        step: Option<&str>,
    ) -> Result<String, String> {
        let wanted = task_id.to_string();
        let Some((task, steps)) = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten()
        else {
            return Err("任务不在了".to_string());
        };
        let now = self.now();
        if let Some(wanted) = step {
            if super::lead_actions::find_step(&steps, wanted).is_none() {
                return Err(format!(
                    "这个任务里没有第 {wanted} 步。它现在有：{}。",
                    steps
                        .iter()
                        .map(|s| format!("第 {} 步「{}」", s.position, s.title))
                        .collect::<Vec<_>>()
                        .join("、")
                ));
            }
        }
        let target = step.and_then(|wanted| super::lead_actions::find_step(&steps, wanted));
        let step_id = target.as_ref().map(|s| s.id.clone());
        let events = self
            .db({
                let task_id = task.id.clone();
                let step_id = step_id.clone();
                move |s| Ok(s.recent_event_texts(&task_id, step_id.as_deref(), LOOK_EVENT_LINES)?)
            })
            .await
            .unwrap_or_default();
        let mut out = String::new();
        match target {
            Some(target) => {
                let mut requeues = u64::from(target.attempt);
                for kind in ["step_retry", "step_requeued"] {
                    requeues += self
                        .db({
                            let (task_id, step_id) = (task.id.clone(), target.id.clone());
                            let kind = kind.to_string();
                            move |s| s.count_step_events(&task_id, &step_id, &kind)
                        })
                        .await
                        .unwrap_or(0) as u64;
                }
                out.push_str(&format!(
                    "【这一步】第 {} 步「{}」— {}\n",
                    target.position,
                    target.title,
                    target.status.label()
                ));
                if target.attention != Attention::None {
                    out.push_str(&format!("（{}）\n", target.attention.label()));
                }
                out.push_str(&format!(
                    "开始于{}；最后一次有进展{}；被重派过 {} 次。\n",
                    ago(target.started_at, now),
                    ago(target.last_progress_at, now),
                    requeues
                ));
                out.push_str("【这一步最近的动态】\n");
                out.push_str(&bullet_lines(&events));
            }
            None => {
                out.push_str("【任务概览】\n");
                let unfinished: Vec<&Step> = steps
                    .iter()
                    .filter(|s| {
                        !matches!(
                            s.status,
                            StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled
                        )
                    })
                    .collect();
                if unfinished.is_empty() {
                    out.push_str("（没有还在做的步骤）\n");
                }
                for step in unfinished {
                    out.push_str(&format!(
                        "{}. 「{}」— {}{}\n",
                        step.position,
                        step.title,
                        step.status.label(),
                        if step.attention != Attention::None {
                            format!("（{}）", step.attention.label())
                        } else {
                            String::new()
                        }
                    ));
                }
                out.push_str("【最近的动态】\n");
                out.push_str(&bullet_lines(&events));
            }
        }
        Ok(out)
    }
}

/// 时间线条目改成「- 」开头的行（空的给一句「（还没有）」）。
fn bullet_lines(texts: &[String]) -> String {
    if texts.is_empty() {
        return "（还没有）\n".to_string();
    }
    texts
        .iter()
        .map(|text| format!("- {}\n", truncate_chars(text.trim(), 200)))
        .collect()
}

/// 「多久之前」的一句话（还没有就「还没开始」）。
fn ago(at: Option<i64>, now: i64) -> String {
    match at {
        None => "还没开始".to_string(),
        Some(at) => {
            let secs = now.saturating_sub(at).max(0) / 1000;
            format!("{} 前", duration_text(secs))
        }
    }
}

fn duration_text(secs: i64) -> String {
    if secs < 60 {
        format!("{secs} 秒")
    } else if secs < 3600 {
        format!("{} 分钟", secs / 60)
    } else {
        format!("{} 小时", secs / 3600)
    }
}
