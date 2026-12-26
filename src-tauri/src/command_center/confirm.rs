//! 方案确认门（v0.10.0 评审修复轮 R1 甲；v0.10.0 公司实测反馈轮第 1 条起按任务记）。
//!
//! 第一次出方案要不要等人点「开始执行」看「自动执行」开关（[`status_after_plan`]）：
//! 没勾（默认）时方案落地不等于开始执行，任务停在 [`TaskStatus::Confirming`]（方案待确认），
//! 步骤全是排队中，巡检不推进它们；人点「开始执行」（[`CommandCenterService::start_task`）
//! 任务才回到按步骤推导的状态。关掉 = 出方案后立刻执行（原来的行为）。
//!
//! **之后**的方案变化（主智能体重出方案、人在界面上直接追加 / 改 / 挪 / 删）看审批档
//! （v0.10.2 需求15，02 第 4 节的规则表，用户定的 D1）：全托管、智能审核的落地就接着跑，不再确认；
//! 人工审核的照旧回「方案待确认」——见 [`confirm_after_adjustment`]。第一次的确认还欠着的
//! （方案从没被人确认过）不论审批档都照旧等人确认。**安排下一批不在这条规则里**（2026-12-26
//! 集中测试 P-3 修复）：请分派者安排的是新的批次、新的活，照 v0.10.0 任务批次定下的口径
//! 「新批次同样过确认门」一律停「方案待确认」，落地点在 `batch.rs` 的 `apply_batch_plan`。
//!
//! 状态的源头在两处：方案落地的地方（`apply_initial_plan` / `apply_replan`）把任务
//! 写成 `Confirming`，这里把它解开。其余环节都顺着这个状态走——档案库写步骤时不
//! 重算「方案待确认」的任务，巡检的纯计算对这种任务跳过「依赖 → 就绪 → 领租约」。
//! 所以这不是界面上的延迟：没有确认，引擎自己不会启动任何步骤。
//!
//! 「方案确认过没有」另记在任务上（`Task::plan_confirmed`，v0.10.1 需求4 评审修复后的真机回归）：
//! 巡检按住谁看的是它，不只看状态。调整方案会把任务改成「分派中」——那只是分派者在想，方案并没有被
//! 确认；没确认的方案在调整期间、调整没成之后（[`status_when_plan_unchanged`]）、应用重起之后
//! （`recover.rs`）都还得按住。

use std::sync::Arc;

use super::batches::task_status_of;
use super::model::*;
use super::service::CommandCenterService;

/// 时间线事件：方案出来了，等人确认。
pub(super) const AWAITING_CONFIRMATION: &str = "plan_awaiting_confirmation";
/// 时间线事件：人确认了方案。
pub(super) const PLAN_CONFIRMED: &str = "plan_confirmed";

/// 「等人确认」那句话。`adjusted` 为真是重新分派之后的方案：只有还没开始的步骤
/// 在等确认，已经在跑的照常跑。
pub(super) fn awaiting_confirmation_text(queued: usize, adjusted: bool) -> String {
    if adjusted {
        format!("方案已调整，其中 {queued} 步还没开始，确认后才会开始执行")
    } else {
        format!("方案已出，共 {queued} 步，确认后才会开始执行")
    }
}

/// 同一句话，按批次说（任务批次：新批次同样过确认门）。第 1 批就是
/// [`awaiting_confirmation_text`]。
pub(super) fn awaiting_confirmation_text_for(batch_no: u32, queued: usize) -> String {
    if batch_no > 1 {
        format!("第 {batch_no} 批方案已出，共 {queued} 步，确认后才会开始执行")
    } else {
        awaiting_confirmation_text(queued, false)
    }
}

/// 方案落地后任务该是什么状态：这个任务要确认（没勾「自动执行」）就是「方案待确认」，
/// 否则按步骤推导、直接开始。
pub(super) fn status_after_plan(confirm_plan: bool, steps: &[Step], adjusted: bool) -> TaskStatus {
    if confirm_plan && (!adjusted || steps.iter().any(|s| s.status == StepStatus::Queued)) {
        return TaskStatus::Confirming;
    }
    derive_task_status(steps, true, false)
}

/// **之后**的方案变化（主智能体重出方案、人在界面上直接追加 / 改 / 挪 / 删；安排下一批不在此列，
/// 见 `batch.rs`——新批次一律过确认门）落地后要不要回「方案待确认」（v0.10.2 需求15，02 第 4 节的规则表，
/// 用户定的 D1：第一次看「自动执行」开关，之后看审批档）。要确认的几种：
/// - 还没有过方案的任务（`plan_revision` 为 0——出方案没成过的「救援式重新分派」也在这里）：
///   这次落地就是它的第一次，照旧看「自动执行」开关；
/// - 方案还没被人确认过的（第一次的确认还欠着）——不论审批档都照旧等：没确认的方案一步都不能跑，
///   这是巡检按 `Task::plan_confirmed` 按住的那条老规矩；
/// - 人工审核的任务——照旧回，人点「开始执行」才接着跑。
/// 确认过一次之后：调整落地就接着跑，也不清「方案确认过没有」。分步指定的任务同样（E30
/// 更正，用户 2026-12-19 否了「任何调整都再确认」——只改一步也该自动排进去；调整新增的
/// 步骤没选执行者就用任务的默认执行者和模型，要换的开跑前从卡上换）。
pub(super) fn confirm_after_adjustment(task: &Task) -> bool {
    if task.plan_revision == 0 {
        return !super::executor_mode::runs_automatically(task);
    }
    !task.plan_confirmed || task.tier == Tier::ManualReview
}

/// 出方案没成、方案没有改动时，任务该是什么状态。方案还没被人确认过（没勾自动执行、人还没点「开始执行」）：
/// 还在等人确认——不能按步骤推成「进行中」，那等于没确认的方案被巡检开跑。其余按步骤推（原方案照旧）。
pub(super) fn status_when_plan_unchanged(task: &Task, steps: &[Step]) -> TaskStatus {
    if task.plan_confirmed {
        task_status_of(steps)
    } else {
        TaskStatus::Confirming
    }
}

/// 确认之后落库：任务回到按步骤推导的状态、记下「方案确认过」，写一条 `plan_confirmed`。返回写下的
/// 时间线；`None` = 任务已经不在等确认（这几秒里被取消了 / 删除了），什么都没动。
/// 「比较后再写」（D1）：只有任务此刻还在「方案待确认」才迁移。
fn confirm_in_store(
    store: &super::store::Store,
    task_id: &str,
    now: i64,
) -> Result<Option<TaskEvent>, String> {
    let mut task = store.get_task(task_id)?;
    if task.status != TaskStatus::Confirming {
        return Ok(None);
    }
    let steps = store.list_steps(task_id)?;
    let mut queued = 0usize;
    let mut queued_batch = 1u32;
    for step in steps.iter().filter(|s| s.status == StepStatus::Queued) {
        queued += 1;
        queued_batch = queued_batch.max(step.batch_no);
    }
    task.status = task_status_of(&steps);
    task.updated_at = now;
    let confirmed = if queued_batch > 1 {
        format!("已确认第 {queued_batch} 批方案，开始执行（{queued} 步待开始）")
    } else {
        format!("已确认方案，开始执行（{queued} 步待开始）")
    };
    let event = NewEvent::new(task_id, None, PLAN_CONFIRMED, confirmed, None, now);
    // 点「开始执行」那一刻的任务设置整份（v0.10.2 需求15，02 第 9 条第 3 点）：存进当前这一版
    // 方案修订，只读的「执行设置」面板以后读这一份（升级前就开始的任务没有修订记录，那一格不写）。
    let settings = super::plan_revisions::start_settings_json(&task);
    store.confirm_plan(&task, Some(&event), Some(settings.as_str()))
}

impl CommandCenterService {
    /// 人确认了方案：任务回到按步骤推导的状态，立刻巡检一次开始推进。
    /// 任务不在「方案待确认」时报带前缀的错误。
    pub async fn start_task(self: &Arc<Self>, task_id: &str) -> Result<Task, String> {
        let wanted = task_id.to_string();
        let now = self.now();
        let started = self.db(move |s| confirm_in_store(s, &wanted, now)).await?;
        match started {
            Some(event) => {
                self.emit_event(&event);
                // 立刻巡检：确认之后不用等下一个两秒。
                self.tick().await;
                let id = task_id.to_string();
                self.db(move |s| s.get_task(&id)).await
            }
            None => {
                let current = self
                    .db({
                        let id = task_id.to_string();
                        move |s| s.get_task(&id)
                    })
                    .await;
                let why = match current {
                    Ok(task) => format!("这个任务不在等确认（现在是「{}」）", task.status.label()),
                    Err(e) => e,
                };
                Err(format!("{ERR_TASK_NOT_CONFIRMABLE}{why}"))
            }
        }
    }
}
