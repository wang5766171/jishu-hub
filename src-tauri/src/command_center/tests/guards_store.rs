//! 状态守卫（D1）在档案库这一层的约定：建行只有一条路，状态迁移是「比较后再
//! 写」，方案落地只对还在分派中的任务生效，取消是一步到位的，关闭了的任务不再
//! 接收时间线和分派者对话。

use super::support::{now, sample_request, sample_step, sample_task, temp_db, BASE_MS};
use crate::command_center::model::*;

fn cancel_event(id: &str) -> NewEvent {
    NewEvent::new(
        id,
        None,
        "task_cancelled",
        "任务已取消，执行中的步骤已中止".into(),
        None,
        now(),
    )
}

#[test]
fn nothing_but_insert_can_create_a_task_row() {
    let (store, _, _dir) = temp_db();
    let mut task = sample_task("t1", TaskStatus::Dispatching);
    task.title = "等方案".into();
    store.insert_task(&task, &TaskContext::default()).unwrap();

    // 同一个 id 不能再建一次。
    assert!(store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default()
        )
        .is_err());

    // 请求行同理：先建一条，取消时它会作废、删除时随任务一起删。
    let mut request = sample_request("r1", "t1", "held");
    store.insert_request(&request).unwrap();

    // 删掉之后：每一种写法都写不回来。
    store
        .cancel_task("t1", &cancel_event("t1"), now())
        .unwrap()
        .expect("取消成功");
    store.delete_task("t1").unwrap();
    assert!(store.get_task("t1").is_err());
    let mut ghost = task.clone();
    ghost.status = TaskStatus::Confirming;
    assert_eq!(
        store
            .transition_task(&ghost, &[TaskStatus::Dispatching], None)
            .unwrap(),
        None
    );
    let step = sample_step("s1", "t1", StepStatus::Queued);
    let event = NewEvent::new("t1", None, "plan_ready", "方案".into(), None, now());
    assert_eq!(
        store
            .apply_plan(
                &ghost,
                &[step],
                &[],
                &[],
                &[event.clone()],
                &[],
                None,
                &[TaskStatus::Dispatching],
                None,
            )
            .unwrap(),
        None
    );
    assert!(!store.set_task_tier("t1", Tier::FullAuto, now()).unwrap());
    assert!(!store
        .set_task_dispatcher_session("t1", "pending-x")
        .unwrap());
    assert_eq!(store.add_event(&event).unwrap(), None);
    let turn = DispatcherTurn {
        at: now(),
        kind: DispatcherTurn::DISPATCH.to_string(),
        step_id: None,
        prompt: "p".into(),
        output: None,
        ok: true,
    };
    assert!(!store.add_dispatcher_turn("t1", &turn).unwrap());
    assert!(
        store.cancel_task("t1", &cancel_event("t1"), now()).is_err(),
        "不存在就是不存在"
    );
    // 迟到的裁决想把请求标成「已裁决」：请求已经不在了，不能被写回来。
    request.state = "decided".into();
    assert!(!store.update_request(&request).unwrap());
    assert!(store.get_request("r1").is_err(), "删掉的请求没有被写回来");
    assert!(store.get_task("t1").is_err(), "任务没有被任何一条路写回来");
}

#[test]
fn plan_landing_is_a_compare_and_set_on_dispatching() {
    let (store, _, _dir) = temp_db();
    for (id, status) in [
        ("dispatching", TaskStatus::Dispatching),
        ("cancelled", TaskStatus::Cancelled),
        ("confirming", TaskStatus::Confirming),
        ("active", TaskStatus::Active),
    ] {
        store
            .insert_task(&sample_task(id, status), &TaskContext::default())
            .unwrap();
    }
    let step = |id: &str| sample_step(id, id, StepStatus::Queued);
    let event = |id: &str| NewEvent::new(id, None, "plan_ready", "方案".into(), None, now());

    for id in ["cancelled", "confirming", "active"] {
        let mut next = store.get_task(id).unwrap();
        next.status = TaskStatus::Confirming;
        next.title = "被改写".into();
        assert_eq!(
            store
                .apply_plan(
                    &next,
                    &[step(id)],
                    &[],
                    &[],
                    &[event(id)],
                    &[],
                    None,
                    &[TaskStatus::Dispatching],
                    None,
                )
                .unwrap(),
            None,
            "{id} 的任务不该接方案"
        );
        assert_eq!(
            store.get_task(id).unwrap().title,
            format!("任务 {id}"),
            "标题没被改"
        );
        assert!(store.list_steps(id).unwrap().is_empty());
        assert!(store.list_events(id, None).unwrap().is_empty());
    }

    let mut next = store.get_task("dispatching").unwrap();
    next.status = TaskStatus::Confirming;
    let written = store
        .apply_plan(
            &next,
            &[step("dispatching")],
            &[],
            &[],
            &[event("dispatching")],
            &[],
            None,
            &[TaskStatus::Dispatching],
            None,
        )
        .unwrap()
        .expect("还在分派中的任务照常落地");
    assert_eq!(written.len(), 1);
    assert_eq!(
        store.get_task("dispatching").unwrap().status,
        TaskStatus::Confirming
    );
    assert_eq!(store.list_steps("dispatching").unwrap().len(), 1);
}

#[test]
fn plan_landing_from_a_pending_conversation_task_is_also_compare_and_set() {
    // 对话里交上来的方案（v0.10.1「出方案改成一段」第一段）：任务此刻「还没有方案」（Pending）
    // 也接——状态检查与写入在同一个事务里；任务被取消 / 删除、或已经落过一份的，不接。
    let (store, _, _dir) = temp_db();
    for (id, status) in [
        ("pending", TaskStatus::Pending),
        ("cancelled", TaskStatus::Cancelled),
    ] {
        store
            .insert_task(&sample_task(id, status), &TaskContext::default())
            .unwrap();
    }
    let step = |id: &str| sample_step(id, id, StepStatus::Queued);
    let event = |id: &str| NewEvent::new(id, None, "plan_ready", "方案".into(), None, now());
    // Pending 的任务接对话里交来的方案：步骤入库、任务行照调用方算好的写。
    let mut next = store.get_task("pending").unwrap();
    next.status = TaskStatus::Confirming;
    next.title = "对话里交来的".into();
    let written = store
        .apply_plan(
            &next,
            &[step("pending")],
            &[],
            &[],
            &[event("pending")],
            &[],
            None,
            &[TaskStatus::Pending],
            None,
        )
        .unwrap()
        .expect("还没有方案的任务接对话里交来的方案");
    assert_eq!(written.len(), 1);
    assert_eq!(
        store.get_task("pending").unwrap().status,
        TaskStatus::Confirming
    );
    assert_eq!(store.list_steps("pending").unwrap().len(), 1);
    // 被取消的任务不接（这一轮交方案的时候任务被取消了）：什么都不写。
    let mut ghost = store.get_task("cancelled").unwrap();
    ghost.status = TaskStatus::Confirming;
    assert_eq!(
        store
            .apply_plan(
                &ghost,
                &[step("cancelled")],
                &[],
                &[],
                &[event("cancelled")],
                &[],
                None,
                &[TaskStatus::Pending],
                None,
            )
            .unwrap(),
        None,
        "取消了的任务不接对话里交来的方案"
    );
    assert!(store.list_steps("cancelled").unwrap().is_empty());
    assert_eq!(
        store.get_task("cancelled").unwrap().status,
        TaskStatus::Cancelled
    );
    // 落过一份之后任务不再是 Pending：第二份落不进去。
    let mut second = store.get_task("pending").unwrap();
    second.status = TaskStatus::Confirming;
    assert_eq!(
        store
            .apply_plan(
                &second,
                &[step("pending-2")],
                &[],
                &[],
                &[event("pending")],
                &[],
                None,
                &[TaskStatus::Pending],
                None,
            )
            .unwrap(),
        None,
        "已经有方案的任务不接第二份"
    );
    assert_eq!(store.list_steps("pending").unwrap().len(), 1);
}

#[test]
fn task_transitions_only_happen_from_the_expected_state() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Dispatching),
            &TaskContext::default(),
        )
        .unwrap();
    let mut next = store.get_task("t1").unwrap();

    // 期待的状态不对：什么都不写。
    next.status = TaskStatus::Confirming;
    next.title = "改".into();
    assert_eq!(
        store
            .transition_task(&next, &[TaskStatus::Confirming], None)
            .unwrap(),
        None
    );
    assert_eq!(
        store.get_task("t1").unwrap().status,
        TaskStatus::Dispatching
    );
    assert_eq!(store.get_task("t1").unwrap().title, "任务 t1");

    let event = NewEvent::new("t1", None, "plan_confirmed", "确认".into(), None, now());
    let written = store
        .transition_task(
            &next,
            &[TaskStatus::Dispatching, TaskStatus::Active],
            Some(&event),
        )
        .unwrap()
        .expect("状态对得上就写");
    assert_eq!(written.kind, "plan_confirmed");
    let after = store.get_task("t1").unwrap();
    // 状态照写；名字不在整行覆盖里（v0.10.3 需求20），手里的 next.title 是「改」，库里还是旧名。
    assert_eq!(after.status.as_str(), "confirming");
    assert_eq!(after.title, "任务 t1", "整行覆盖不碰名字（需求20）");
    assert_eq!(store.list_events("t1", None).unwrap().len(), 1);
}

#[test]
fn cancelling_is_one_step_and_final() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Dispatching),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_step(&sample_step("s1", "t1", StepStatus::Queued))
        .unwrap();
    store
        .insert_step(&sample_step("s2", "t1", StepStatus::Completed))
        .unwrap();
    store
        .insert_request(&sample_request("r1", "t1", "held"))
        .unwrap();

    let at = BASE_MS + 5;
    let cancelled = store
        .cancel_task("t1", &cancel_event("t1"), at)
        .unwrap()
        .expect("取消成功");
    assert_eq!(cancelled.event.kind, "task_cancelled");
    assert_eq!(cancelled.closed_requests, vec!["r1".to_string()]);
    assert_eq!(cancelled.cancelled_steps, vec!["s1".to_string()]);
    let task = store.get_task("t1").unwrap();
    assert_eq!(task.status, TaskStatus::Cancelled);
    assert_eq!(task.finished_at, Some(at));
    let s1 = store.get_step("s1").unwrap();
    assert_eq!(
        (s1.status, s1.finished_at),
        (StepStatus::Cancelled, Some(at))
    );
    assert_eq!(
        store.get_step("s2").unwrap().status,
        StepStatus::Completed,
        "到了终态的不动"
    );
    assert_eq!(store.get_request("r1").unwrap().state, "failed");
    assert!(store.list_open_requests(Some("t1")).unwrap().is_empty());

    // 再取消一次：什么都不做；已完成的不能取消。
    assert!(
        store
            .cancel_task("t1", &cancel_event("t1"), now())
            .unwrap()
            .is_none(),
        "already cancelled"
    );
    assert_eq!(
        store.list_events("t1", None).unwrap().len(),
        1,
        "没有多写时间线"
    );
    store
        .insert_task(
            &sample_task("t2", TaskStatus::Done),
            &TaskContext::default(),
        )
        .unwrap();
    let error = store
        .cancel_task("t2", &cancel_event("t2"), now())
        .unwrap_err();
    assert!(error.starts_with(ERR_TASK_DONE), "{error}");
    assert_eq!(store.get_task("t2").unwrap().status, TaskStatus::Done);
}

#[test]
fn events_and_turns_are_not_recorded_for_closed_tasks() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_task(
            &sample_task("t2", TaskStatus::Cancelled),
            &TaskContext::default(),
        )
        .unwrap();
    let event = |id: &str| NewEvent::new(id, None, "x", "y".into(), None, now());
    assert!(store.add_event(&event("t1")).unwrap().is_some());
    assert_eq!(
        store.add_event(&event("t2")).unwrap(),
        None,
        "取消了的任务不再长时间线"
    );
    assert_eq!(
        store.add_event(&event("nope")).unwrap(),
        None,
        "不存在的任务没有孤儿事件"
    );
    assert_eq!(store.list_events("t2", None).unwrap().len(), 0);
    let turn = DispatcherTurn {
        at: now(),
        kind: DispatcherTurn::DECIDE.to_string(),
        step_id: None,
        prompt: "p".into(),
        output: None,
        ok: true,
    };
    assert!(
        store.add_dispatcher_turn("t2", &turn).unwrap(),
        "已取消的任务还记在途的那一轮（任务还在）"
    );
    assert!(!store.add_dispatcher_turn("nope", &turn).unwrap());
    assert!(store.list_dispatcher_turns("nope").unwrap().is_empty());
}

#[test]
fn tier_and_session_updates_cannot_touch_the_status() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    assert!(store
        .set_task_tier("t1", Tier::ManualReview, BASE_MS + 9)
        .unwrap());
    assert!(store
        .set_task_dispatcher_session("t1", "pending-d")
        .unwrap());
    let task = store.get_task("t1").unwrap();
    assert_eq!(task.tier, Tier::ManualReview);
    assert_eq!(task.dispatcher_session_id.as_deref(), Some("pending-d"));
    assert_eq!(task.status, TaskStatus::Active);
    assert_eq!(task.updated_at, BASE_MS + 9);
}
