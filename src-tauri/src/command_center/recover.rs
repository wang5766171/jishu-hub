//! 启动恢复的落库部分（D9 / D10；v0.10.0 一页纸批注第 7 条改了头一条）。规则见
//! [`CommandCenterService::recover`]：
//! - 档案里还在「执行中」的步骤——进程已经不在了——按设置分两种：
//!   - 「重启后自动重试」开着（默认；用户 2026-12-04：「改成自动重试」）：重新排队，下一轮巡检
//!     接着原来的会话自动再执行一遍（发给执行者的指令带一句「上一轮被应用重启打断，先确认
//!     做到哪了」，见 `engine.rs` 的 `restart_note`）；步骤还没有会话号的（重启发生在这一轮
//!     刚发出、会话号还没记下来的时候）会开新会话、从头做（同一个函数按有没有会话选说明）；
//!   - 关着：标「已打断」并进入处理面板，等人推进或重试（原先的做法）；
//! - **租约还属于别的活实例的步骤不动**（v0.10.2 需求16 的「一个步骤一个执行者」）：那边的进程
//!   还在管它，这边重排就是第二个执行者；它名下未完结的请求也不作废。没归属的、归属的实例已经
//!   不在了的照旧（B16-只有一个实例时照旧）；
//! - 没处理完的执行者请求作废（它们随进程一起没了）：所在步骤重新排队的，请求作废后随步骤
//!   一起重来；步骤留给人的，标「需你答复」以便在处理面板里看到；
//! - 停在「分派中」的任务按步骤重算状态——除非这个方案还没人确认过（调整方案调到一半应用就关了）：
//!   回到「方案待确认」，时间线上说一声。停在「方案待确认」的任务不动它的任务状态：它的
//!   步骤照上面两条处理，巡检本来就不推进这种任务的步骤（R1），重新排队的要等任务确认后才执行
//!   （时间线上写的是「已重新排队，等你确认方案后执行」，不说「已自动重新执行」）。
//!
//! 返回重新排队的步骤 id（引擎记下它们，发指令时才知道要带「被重启打断」的那句说明）。

use std::collections::HashSet;

use super::batches::task_status_of;
use super::model::*;
use super::store::Store;

/// 启动恢复的落库部分。`auto_retry`：执行中的步骤是重新排队（真）还是标「已打断」（假）。
/// `live_others`：此刻**别的**活实例（v0.10.2 需求16）——租约归它们的步骤不动、请求不作废。
/// 返回（重新排队的步骤 id，标了「已打断」的步骤 id）——后者给引擎按「被系统中止」处置
/// （v0.10.2 需求15 批次02：全托管、智能审核请主会话看一次，人工审核停给人）。
pub(super) fn recover_in_store(
    store: &Store,
    now: i64,
    auto_retry: bool,
    live_others: &HashSet<String>,
) -> Result<(Vec<String>, Vec<String>), String> {
    let running = store.list_all_nonterminal_steps()?;
    // 方案还没被人确认的任务（R1）：巡检不推进它的步骤，重新排队的步骤要等人确认了方案才会执行。
    // 看任务上记的「方案确认过没有」，不只看状态：方案没确认过、正在调整方案的（状态是「分派中」）也算。
    let unconfirmed: HashSet<String> = store
        .list_tasks()?
        .into_iter()
        .filter(|t| !t.plan_confirmed)
        .map(|t| t.id)
        .collect();
    let mut events: Vec<NewEvent> = Vec::new();
    let mut requeued: Vec<String> = Vec::new();
    let mut interrupted: Vec<String> = Vec::new();
    // 重新排队、但要等方案确认后才执行的步骤（它们名下的请求作废时另有说法）。
    let mut waiting: Vec<String> = Vec::new();
    // 别的活实例正在管的步骤（它们的请求也不动）。
    let mut foreign: HashSet<String> = HashSet::new();
    for mut step in running
        .into_iter()
        .filter(|s| s.status == StepStatus::Running)
    {
        // 一个步骤一个执行者（v0.10.2 需求16）：租约还属于别的活实例 → 这一步不动（不重排、不标打断、
        // 请求不作废）。那边退出了 / 心跳过期了再由接管的那一轮恢复处理。
        if step
            .lease_owner
            .as_deref()
            .is_some_and(|owner| live_others.contains(owner))
        {
            foreign.insert(step.id.clone());
            continue;
        }
        // 两种做法共同的收尾：进程没了，租约和卡住标记都不作数。
        step.suspected_stuck = false;
        step.stuck_since = None;
        step.lease_token = None;
        step.lease_at = None;
        step.lease_owner = None;
        step.updated_at = now;
        if auto_retry {
            // 和人点「重试」落到同一个状态（`retry_step`）：回到就绪、尝试与返工计数清零；
            // 会话号不动——接着原来的会话做，执行者看得到自己上一轮做到哪了。
            step.status = StepStatus::Ready;
            step.attention = Attention::None;
            step.started_at = None;
            step.last_progress_at = None;
            step.attempt = 0;
            step.rework_rounds = 0;
            step.error = None;
            step.finished_at = None;
            requeued.push(step.id.clone());
            let how = if step
                .session_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
            {
                "（接着原来的会话，先确认做到哪了）"
            } else {
                "（原来的会话没记下来，从头执行）"
            };
            // 任务还停在「方案待确认」（或者方案没确认过、正在调整）：这一步排回去了也不会自己开始，
            // 不能写「已自动重新执行」。
            let waits_for_confirmation = unconfirmed.contains(&step.task_id);
            if waits_for_confirmation {
                waiting.push(step.id.clone());
            }
            events.push(NewEvent::new(
                &step.task_id,
                Some(&step.id),
                "step_requeued",
                format!(
                    "{}：应用重启时步骤被中断，{}{how}",
                    step.label(),
                    if waits_for_confirmation {
                        "已重新排队，等你确认方案后执行"
                    } else {
                        "已自动重新执行"
                    }
                ),
                None,
                now,
            ));
        } else {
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
            // 「停下的说明」：重启打断的也写一行，面板上说得清为什么要处理（02 的 17.1）。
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
        }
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
        let again = step_id
            .as_deref()
            .is_some_and(|id| requeued.iter().any(|r| r == id));
        events.push(NewEvent::new(
            &task_id,
            step_id.as_deref(),
            "request_failed",
            if again && step_id.as_deref().is_some_and(|id| waiting.iter().any(|w| w == id)) {
                "应用重启时执行者的请求没能处理完，已作废；所在步骤已重新排队，等你确认方案后才会执行"
                    .to_string()
            } else if again {
                "应用重启时执行者的请求没能处理完，已作废；所在步骤会自动重新执行，需要的话它会再问"
                    .to_string()
            } else {
                "应用重启时执行者的请求没能处理完，已作废；推进或重试所在步骤即可".to_string()
            },
            None,
            now,
        ));
        if again {
            continue;
        }
        if let Some(step_id) = step_id {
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
    Ok((requeued, interrupted))
}
