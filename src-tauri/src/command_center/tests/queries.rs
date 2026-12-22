//! `queries.rs` 的读一致性：任务详情不能读到「方案落地」撕开的两半。
//! 档案库层面的等价守卫是 `Store::get_task_with_steps`（`tests/store.rs`）；
//! 这里守的是服务层给界面用的那一份（任务、步骤、时间线、请求、批次）。

use std::sync::Arc;

use super::support::{sample_step, sample_task, Harness};
use crate::command_center::model::*;

/// 两边各跑多少轮：几千轮里「落地」的事务足够密，读到中间态的机会不靠运气。
const ROUNDS: usize = 3000;

/// `get_task` 不能读到「方案落地」撕开的两半。方案落地是一个事务（任务状态与步骤
/// 一起换，[`crate::command_center::store::Store::apply_plan`]）：一个线程不停地
/// 「落地 ↔ 清空」（落地：任务转「方案待确认」并写入步骤；清空：删掉步骤、任务转回
/// 「分派中」），另一个线程不停地读任务详情。不变量：**有步骤 ⇔ 任务已停在「方案
/// 待确认」**——任务与步骤分开各开一条连接读，会读到「任务还是旧状态、步骤已经是
/// 新的」（或反过来）的中间态。全程在临时档案库上（`Harness` 自带），不碰用户目录。
#[test]
fn get_task_never_reads_a_torn_plan_landing() {
    let h = Harness::new();
    let dispatching = sample_task("t1", TaskStatus::Dispatching);
    h.store
        .insert_task(&dispatching, &TaskContext::default())
        .expect("建任务");
    let mut landed = dispatching.clone();
    landed.status = TaskStatus::Confirming;
    landed.plan_summary = Some("一步方案".to_string());
    let step = sample_step("t1-s1", "t1", StepStatus::Queued);

    let writer = {
        let store = h.store.clone();
        std::thread::spawn(move || {
            for round in 0..ROUNDS {
                let applied = if round % 2 == 0 {
                    store.apply_plan(
                        &landed,
                        &[step.clone()],
                        &[],
                        &[],
                        &[],
                        &[],
                        None,
                        &[TaskStatus::Dispatching],
                        None,
                    )
                } else {
                    store.apply_plan(
                        &dispatching,
                        &[],
                        &[step.id.clone()],
                        &[],
                        &[],
                        &[],
                        None,
                        &[TaskStatus::Confirming],
                        None,
                    )
                }
                .expect("落地 / 清空的事务");
                assert!(applied.is_some(), "第 {round} 轮状态对不上，事务没有写");
            }
        })
    };
    let reader = {
        let svc = Arc::clone(&h.svc);
        std::thread::spawn(move || {
            let mut torn: Vec<String> = Vec::new();
            for _ in 0..ROUNDS {
                let detail = svc.get_task("t1").expect("读任务详情");
                let settled = detail.task.status == TaskStatus::Confirming;
                if detail.steps.is_empty() == settled {
                    torn.push(format!(
                        "任务状态 {:?}，步骤 {} 条",
                        detail.task.status,
                        detail.steps.len()
                    ));
                }
            }
            torn
        })
    };
    writer.join().expect("写线程收场");
    let torn = reader.join().expect("读线程收场");
    assert!(
        torn.is_empty(),
        "任务详情读到中间态 {} 次（前几次：{:?}）",
        torn.len(),
        &torn[..torn.len().min(5)],
    );
}
