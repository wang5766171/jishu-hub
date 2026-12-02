//! 启动恢复的落库部分（D9 / D10）。规则见 `CommandCenterService::recover`：
//! 档案里还在「执行中」的步骤标「已打断」并进入处理面板，不自动续跑；没处理完的
//! 执行者请求作废；停在「分派中」的任务按步骤重算状态。停在「方案待确认」的任务
//! 不碰（它的步骤都还没开始）。

use super::batches::task_status_of;
use super::model::*;
use super::store::Store;

/// 启动恢复的落库部分。
pub(super) fn recover_in_store(store: &Store, now: i64) -> Result<(), String> {
    let running = store.list_all_nonterminal_steps()?;
    let mut events: Vec<NewEvent> = Vec::new();
    for mut step in running
        .into_iter()
        .filter(|s| s.status == StepStatus::Running)
    {
        step.status = StepStatus::Interrupted;
        step.attention = Attention::Blocked;
        step.error = Some("应用重启时步骤被中断".to_string());
        step.suspected_stuck = false;
        step.stuck_since = None;
        step.lease_token = None;
        step.lease_at = None;
        step.updated_at = now;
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
        store.update_step(&step)?;
    }
    let open = store.list_open_requests(None)?;
    for mut rec in open {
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
        } else {
            task.status = task_status_of(&steps);
            task.updated_at = now;
            store.transition_task(&task, &[TaskStatus::Dispatching], None)?;
        }
    }
    for ev in &events {
        store.add_event(ev)?;
    }
    Ok(())
}
