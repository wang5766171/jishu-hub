//! 启动恢复的落库部分。规则见 [`CommandCenterService::recover`]（`service/tick.rs`）：
//! - 档案里还在「执行中」的步骤——进程已经不在了——一律标「已打断」、进处理面板（任务「需要你处理」），
//!   **不自动重新执行**：应用启动以后任务指挥台不自动执行任何事，要继续由人点「推进」或「重试」
//!   （v0.10.2 需求15 批次13，用户 2026-12-21：「启动没完成的任务、失败的任务不要重新执行了，
//!   只是用红点标记下就行，需要人去手动触发」；取代 2026-12-04 的「改成自动重试」）；
//! - 被重启打断的步骤所在的任务整体停下：那一步没被人处理（推进 / 重试 / 跳过 / 暂缓）之前，这个任务里
//!   没开跑的步骤也不派——巡检把这样的任务当「方案没确认」的任务一样不推进（判定的查询是
//!   [`Store::restart_interrupted_task_ids`]，用在 `tick_inner`）；
//! - **租约还属于别的活实例的步骤不动**（v0.10.2 需求16 的「一个步骤一个执行者」）：那边的进程
//!   还在管它，这边标打断就是第二个执行者；它名下未完结的请求也不作废。没归属的、归属的实例已经
//!   不在了的照旧（B16-只有一个实例时照旧）；
//! - 没处理完的执行者请求作废（它们随进程一起没了）：所在步骤标「需你答复」以便在处理面板里看到
//!   （步骤本身是被重启打断的那些已经在面板里、写的是重启打断，不改标）；
//! - 停在「分派中」的任务按步骤重算状态——除非这个方案还没人确认过（调整方案调到一半应用就关了）：
//!   回到「方案待确认」，时间线上说一声。停在「方案待确认」的任务不动它的任务状态：它的
//!   步骤照上面处理，巡检本来就不推进这种任务的步骤（R1）。
//!
//! 返回标了「已打断」的步骤 id。

use std::collections::HashSet;

use super::batches::task_status_of;
use super::model::*;
use super::store::Store;

/// 启动恢复的落库部分。`live_others`：此刻**别的**活实例（v0.10.2 需求16）——租约归它们的步骤
/// 不动、请求不作废。返回标了「已打断」的步骤 id。
pub(super) fn recover_in_store(
    store: &Store,
    now: i64,
    live_others: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let running = store.list_all_nonterminal_steps()?;
    let mut events: Vec<NewEvent> = Vec::new();
    let mut interrupted: Vec<String> = Vec::new();
    // 别的活实例正在管的步骤（它们的请求也不动）。
    let mut foreign: HashSet<String> = HashSet::new();
    for mut step in running
        .into_iter()
        .filter(|s| s.status == StepStatus::Running)
    {
        // 一个步骤一个执行者（v0.10.2 需求16）：租约还属于别的活实例 → 这一步不动（不标打断、
        // 请求不作废）。那边退出了 / 心跳过期了再由接管的那一轮恢复处理。
        if step
            .lease_owner
            .as_deref()
            .is_some_and(|owner| live_others.contains(owner))
        {
            foreign.insert(step.id.clone());
            continue;
        }
        // 进程没了，租约和卡住标记都不作数。
        step.suspected_stuck = false;
        step.stuck_since = None;
        step.lease_token = None;
        step.lease_at = None;
        step.lease_owner = None;
        step.updated_at = now;
        step.status = StepStatus::Interrupted;
        step.attention = Attention::Blocked;
        step.error = Some("应用重启时步骤被中断".to_string());
        interrupted.push(step.id.clone());
        events.push(NewEvent::new(
            &step.task_id,
            Some(&step.id),
            "step_interrupted",
            format!(
                "{}：应用重启时步骤被中断，已有产出保留，可推进或重试",
                step.label()
            ),
            None,
            now,
        ));
        // 「停下的说明」：重启打断的也写一行，面板上说得清为什么要处理、怎么继续（02 的 17.1）。
        store.add_step_stop(
            &step.task_id,
            &step.id,
            StopKind::Restart,
            &format!("{}在应用重启时被中断。已经做到的部分都还在", step.label()),
            Some("要继续，点「推进」或「重试」"),
            StopBy::System,
            now,
            None,
        )?;
        store.update_step(&step)?;
    }
    let open = store.list_open_requests(None)?;
    for mut rec in open {
        // 别的活实例正在管的步骤：它的请求也归它（那边还答得上）。
        if rec
            .step_id
            .as_deref()
            .is_some_and(|id| foreign.contains(id))
        {
            continue;
        }
        rec.state = RequestState::Failed.as_str().to_string();
        rec.final_answer = Some("应用重启时没能处理完，已作废".to_string());
        rec.resolved_at = Some(now);
        store.update_request(&rec)?;
        let task_id = rec.task_id.clone();
        let step_id = rec.step_id.clone();
        events.push(NewEvent::new(
            &task_id,
            step_id.as_deref(),
            "request_failed",
            "应用重启时执行者的请求没能处理完，已作废；推进或重试所在步骤即可".to_string(),
            None,
            now,
        ));
        if let Some(step_id) = step_id {
            // 被重启打断的步骤已经带着「重启打断」的说明进了处理面板（上面写的是怎么继续）：
            // 作废的请求不再把它改标「需你答复」——请求已经答不了了。
            if interrupted.contains(&step_id) {
                continue;
            }
            if let Ok(mut step) = store.get_step(&step_id) {
                if step.attention != Attention::ManualReview {
                    step.attention = Attention::ManualReview;
                    step.updated_at = now;
                    store.update_step(&step)?;
                }
            }
        }
    }
    for mut task in store.list_tasks()? {
        if task.status != TaskStatus::Dispatching {
            continue;
        }
        let steps = store.list_steps(&task.id)?;
        // 安排到一半的新批次（任务批次）：还没拿到方案应用就重启了——撤掉它，任务回到上一批
        // 的状态（同一个事务里写时间线，见 `Store::withdraw_batch`）。
        let interrupted = store
            .list_batches(&task.id)?
            .pop()
            .filter(|b| b.no > 1 && steps.iter().all(|s| s.batch_no != b.no));
        if let Some(batch) = interrupted {
            let event = NewEvent::new(
                &task.id,
                None,
                "dispatch_gave_up",
                format!("应用重启时第 {} 批没有安排完成，需要重新安排", batch.no),
                None,
                now,
            );
            store.withdraw_batch(&task.id, now, &event)?;
            continue;
        }
        // 比较后再写：只动此刻还在分派中的任务。
        if steps.is_empty() {
            task.status = TaskStatus::Attention;
            task.updated_at = now;
            store.transition_task(&task, &[TaskStatus::Dispatching], None)?;
            events.push(NewEvent::new(
                &task.id,
                None,
                "dispatch_failed",
                "应用重启时分派没有完成，请重新分派".to_string(),
                None,
                now,
            ));
        } else if !task.plan_confirmed {
            // 有方案、还没人确认过：停在这里是因为调整方案调到一半应用就关了。方案没有改动，回到
            // 「方案待确认」——按步骤推会推成「进行中」，没确认的方案就被巡检开跑了。
            task.status = TaskStatus::Confirming;
            task.updated_at = now;
            store.transition_task(&task, &[TaskStatus::Dispatching], None)?;
            events.push(NewEvent::new(
                &task.id,
                None,
                "dispatch_gave_up",
                "应用重启时这次调整方案没有完成，方案没有改动，还在等你确认".to_string(),
                None,
                now,
            ));
        } else {
            task.status = task_status_of(&steps);
            task.updated_at = now;
            store.transition_task(&task, &[TaskStatus::Dispatching], None)?;
        }
    }
    for ev in &events {
        store.add_event(ev)?;
    }
    Ok(interrupted)
}
