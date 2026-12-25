//! 调整方案落地前的影响面回执与确认门（v0.10.3 需求3 批次06 反馈）。
//!
//! 校验通过的调整方案会停掉正在执行的步骤时，不再校验一过就落地：先对着任务此刻的行干跑一遍合并
//! （[`super::plan_build::replan_impact`]）算出「将停掉 N 个在跑 / 新建 M 个 / 跳过 K 个 / 原地改 R 个」，
//! 写一条 `replan_impact` 时间线；N > 0 时把回执连同「确认落地 / 放弃」交回**分派者**（`replan_confirm`
//! 轮，审批档同款：引擎出考卷、分派者答一个 JSON 决定），确认了才落地。放弃 / 等不到答复 / 被搅了 /
//! 被点停：方案没有改动，任务回原方案该在的状态，记一条 `plan_issue`。
//!
//! 从 `dispatch.rs` 拆出来只为守住它的千行上限（需求4 L5）；出方案的重试循环与落地仍在那边。

use super::batch::DispatchJob;
use super::launcher::{AskTurn, DISPATCH_BUSY_ERR, DISPATCH_STOPPED_ERR, DISPATCH_TIMEOUT_ERR};
use super::model::*;
use super::plan_build::{replan_impact, ReplanImpact};
use super::prompts::{self, PlannedStep};
use super::reply_parse;
use super::{confirm, CommandCenterService};

/// 影响面确认最多问分派者 2 次（答不出按放弃）。
pub(crate) const MAX_CONFIRM_TRIES: u32 = 2;

impl CommandCenterService {
    /// 落地前的影响面回执与确认门（`run_dispatch` 在校验通过之后、落地之前调）。`Ok(())` = 可以落地；
    /// `Err` = 这次调整没有落地、收场已经做过（任务回原方案该在的状态、`plan_issue` 带原因），
    /// 文案给 `run_dispatch` 原样往上抛。
    pub(super) async fn replan_impact_gate(
        &self,
        permit: &tokio::sync::OwnedMutexGuard<()>,
        task: &Task,
        instruction: &str,
        all_steps: &[Step],
        plan: &[PlannedStep],
    ) -> Result<(), String> {
        let impact = replan_impact(&task.id, all_steps, plan, self.now());
        self.push_event(NewEvent::new(
            &task.id,
            None,
            "replan_impact",
            format!("调整方案校验通过，落地前的影响面：{}", impact.summary()),
            Some(impact.data()),
            self.now(),
        ))
        .await?;
        if impact.stop_running.is_empty() {
            // 不停掉任何在跑的步骤：不多问一句，照旧落地。
            return Ok(());
        }
        let error = match self
            .confirm_replan_impact(permit, task, instruction, &impact)
            .await
        {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        if error == DISPATCH_STOPPED_ERR {
            self.dispatch_stopped(
                task,
                &DispatchJob::Replan(instruction.to_string()),
                all_steps,
            )
            .await;
            self.note_plan_issue(&task.id, "被你点停了，方案没有改动".to_string())
                .await;
            return Err(error);
        }
        // 放弃 / 等不到答复 / 被搅了：方案没有改动，任务回原方案该在的状态。
        let timed_out = error == DISPATCH_TIMEOUT_ERR;
        let not_sent = error == DISPATCH_BUSY_ERR;
        let text = if timed_out {
            "等待分派者确认影响面超时，方案没有改动".to_string()
        } else if not_sent {
            "分派者上一轮还没停下来，影响面确认没有问成，方案没有改动".to_string()
        } else {
            format!("{error}；原方案保持不变")
        };
        self.close_dispatch(
            task,
            confirm::status_when_plan_unchanged(task, all_steps),
            text,
        )
        .await;
        let why = if timed_out {
            format!(
                "等待确认超时：影响面确认超过 {} 秒还没拿到",
                self.settings().dispatch_timeout_secs
            )
        } else if not_sent {
            "被搅了：分派者上一轮还没停下来，影响面确认没有发出去".to_string()
        } else {
            format!("分派者没有确认落地：{error}")
        };
        self.note_plan_issue(&task.id, why).await;
        Err(error)
    }

    /// 确认门本身：把四个计数与要停掉的那几步交回分派者（`replan_confirm` 轮），答 land 才落地。
    /// 答不出带纠正说明再问一次（最多 [`MAX_CONFIRM_TRIES`]），仍答不出按放弃（代定 E(需求3)-12：
    /// 宁可不动方案）。`Err` 的文案：放弃时是「分派者放弃了这次调整（影响面：…）」，超时 / 被搅了 /
    /// 被点停与出方案失败同样的错误串（`DISPATCH_*_ERR`），收场在 [`Self::replan_impact_gate`]。
    async fn confirm_replan_impact(
        &self,
        permit: &tokio::sync::OwnedMutexGuard<()>,
        task: &Task,
        instruction: &str,
        impact: &ReplanImpact,
    ) -> Result<(), String> {
        let mut corrective: Option<String> = None;
        for _ in 0..MAX_CONFIRM_TRIES {
            let prompt = prompts::replan_confirm_prompt(
                instruction,
                &impact.summary(),
                &impact.stop_running,
            );
            let prompt = match corrective.take() {
                Some(reason) => format!(
                    "{prompt}\n【注意】上一次的输出有问题：{reason}。请重新只输出一个 JSON 对象。"
                ),
                None => prompt,
            };
            let text = self
                .ask_dispatcher_holding(
                    permit,
                    &task.id,
                    DispatcherTurn::REPLAN_CONFIRM,
                    None,
                    move |_, _| AskTurn {
                        prompt,
                        recorded_prompt: None,
                    },
                )
                .await?;
            match reply_parse::parse_replan_confirm(&text) {
                Some(true) => return Ok(()),
                Some(false) => {
                    return Err(format!(
                        "分派者放弃了这次调整（影响面：{}），方案没有改动",
                        impact.summary()
                    ))
                }
                None => corrective = Some("要答 {\"decision\": \"land\"}（确认落地）或 {\"decision\": \"drop\"}（放弃），没有认出你的决定".to_string()),
            }
        }
        Err(format!(
            "分派者连续 {MAX_CONFIRM_TRIES} 次没有答出确认还是放弃，按放弃处理（影响面：{}），方案没有改动",
            impact.summary()
        ))
    }
}
