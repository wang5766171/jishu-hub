//! 场景：执行模型定格在任务上（v0.10.0 公司实测反馈轮第 3 / 4 / 7 条）——建任务时落库、
//! 步骤发起时带它下发、任务详情给出每一步实际用的模型。

use super::support::*;
use crate::command_center::model::*;

/// CU-I2：建任务时执行模型落库（首尾空白去掉）；只给一半按没给处理，跟随全局激活模型。
#[tokio::test]
async fn creating_a_task_stores_its_frozen_executor_model() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.executor_provider = Some("provider-y".to_string());
    req.executor_model = Some(" model-y ".to_string());
    let task = h.create_with(req).await;
    let expected = Some(ModelRef {
        provider: "provider-y".to_string(),
        model: "model-y".to_string(),
    });
    assert_eq!(task.executor_model_ref(), expected);
    assert_eq!(
        h.task(&task.id).executor_model_ref(),
        expected,
        "读回来还是它"
    );

    let mut half = request(Tier::FullAuto);
    half.executor_provider = Some("provider-y".to_string());
    let half = h.create_with(half).await;
    assert_eq!(
        half.executor_model_ref(),
        None,
        "只给服务商没给模型：按没给处理"
    );
    assert!(half.executor_provider.is_none() && half.executor_model.is_none());

    assert_eq!(
        h.create_with(request(Tier::FullAuto))
            .await
            .executor_model_ref(),
        None
    );

    // 任务后来被整行覆盖（出方案、状态变化、步骤开始跑）也不会把定格的模型冲掉。
    // 换一个新的指挥台：前面几个任务的分派还在等回音，方案要回给这个任务的分派。
    let h = Harness::new();
    let mut again = request(Tier::FullAuto);
    again.executor_provider = Some("provider-y".to_string());
    again.executor_model = Some("model-y".to_string());
    let task = h.create_with(again).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let step = h.step(&task.id, "干活");
    let _ = h.step_key(&step).await;
    assert_eq!(
        h.task(&task.id).executor_model_ref(),
        expected,
        "任务推进、整行覆盖之后定格的执行模型还在"
    );
    h.settle().await;
}

/// CU-I3：步骤发起时下发的就是任务上定格的执行模型，并且「会话里已经锁了模型就不覆盖」；
/// 没定格的旧任务不带模型。
#[tokio::test]
async fn executor_turns_carry_the_frozen_model_of_their_task() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.executor_provider = Some("provider-y".to_string());
    req.executor_model = Some("model-y".to_string());
    let task = h.create_with(req).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let step = h.step(&task.id, "干活");
    let _ = h.step_key(&step).await;
    let send = h.executor_sends().remove(0);
    assert_eq!(send.provider.as_deref(), Some("provider-y"));
    assert_eq!(send.model.as_deref(), Some("model-y"));
    assert!(
        send.keep_session_model,
        "执行者的回合：会话里已经锁了模型就不覆盖"
    );
    h.settle().await;

    let legacy = Harness::new();
    let (_task, _step, _key) = legacy.start_single(Tier::FullAuto).await;
    let send = legacy.executor_sends().remove(0);
    assert_eq!(
        send.provider, None,
        "没定格执行模型的任务：不带模型，跟随全局激活模型"
    );
    assert_eq!(send.model, None);
    // 分派者照旧每次都锁成给定的模型（不受「保留会话上已有的锁」影响）。
    let dispatcher = legacy.dispatcher_send(1);
    assert_eq!(dispatcher.provider.as_deref(), Some("provider-x"));
    assert!(!dispatcher.keep_session_model);
}

/// CU-I5：任务详情给出每一步实际用的模型——会话里锁了 → 锁的那个（人在会话里手动切过）；
/// 没锁 → 任务上定格的；还没解析出会话号 / 旧任务 → 没有时为空。
#[tokio::test]
async fn task_detail_reports_the_model_each_step_actually_uses() {
    let h = Harness::new();
    let mut task = sample_task("t-freeze", TaskStatus::Active);
    task.executor_provider = Some("provider-y".to_string());
    task.executor_model = Some("model-y".to_string());
    h.store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut locked = sample_step("t-freeze-s1", "t-freeze", StepStatus::Running);
    locked.session_id = Some("cc-test-detail-locked-session".to_string());
    h.store.insert_step(&locked).unwrap();
    let mut plain = sample_step("t-freeze-s2", "t-freeze", StepStatus::Queued);
    plain.session_id = Some("cc-test-detail-plain-session".to_string());
    h.store.insert_step(&plain).unwrap();
    let mut unresolved = sample_step("t-freeze-s3", "t-freeze", StepStatus::Queued);
    unresolved.session_id = None;
    h.store.insert_step(&unresolved).unwrap();
    // 人在第一个步骤的会话里手动切过模型。
    crate::session_models::set_session_model(
        "cc-test-detail-locked-session",
        "provider-u",
        "model-u",
    )
    .unwrap();

    let frozen = Some(ModelRef {
        provider: "provider-y".to_string(),
        model: "model-y".to_string(),
    });
    let detail = h.svc.get_task("t-freeze").unwrap();
    let by_id = |id: &str| {
        detail
            .steps
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .executor_model
            .clone()
    };
    assert_eq!(
        by_id("t-freeze-s1"),
        Some(ModelRef {
            provider: "provider-u".to_string(),
            model: "model-u".to_string()
        }),
        "会话里锁了模型：以锁的为准"
    );
    assert_eq!(
        by_id("t-freeze-s2"),
        frozen.clone(),
        "会话没锁：任务上定格的"
    );
    assert_eq!(
        by_id("t-freeze-s3"),
        frozen,
        "还没解析出会话号：也是任务上定格的"
    );

    // 旧任务（没定格执行模型）：没有会话锁就没有。
    let mut legacy = sample_task("t-legacy", TaskStatus::Active);
    legacy.status = TaskStatus::Active;
    h.store
        .insert_task(&legacy, &TaskContext::default())
        .unwrap();
    let mut step = sample_step("t-legacy-s1", "t-legacy", StepStatus::Running);
    step.session_id = Some("cc-test-detail-legacy-session".to_string());
    h.store.insert_step(&step).unwrap();
    let detail = h.svc.get_task("t-legacy").unwrap();
    assert_eq!(detail.steps[0].executor_model, None);
}
