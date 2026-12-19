//! 任务会话判定（v0.10.2 需求15 批次04，用户裁决 D19「任务模式下不提供只读模式」）：
//! 主智能体工作目录里的会话、某一步骤的会话——只读命令（`command_center_task_context`）、
//! 发送入口（经接入层装进运行时层的判定源）与审批链共用这一个口径
//! （`CommandCenterService::is_task_session`）。

use super::support::{sample_step, sample_task, Harness, PROJECT_A};
use crate::command_center::launcher::Role;
use crate::command_center::model::*;

/// 主智能体工作目录里的会话 → 是任务会话（真实号 / 临时键都算——按目录认，不看会话号）；
/// 项目目录里的普通会话 → 不是。
#[test]
fn lead_workspace_session_is_task_session() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let home = tempfile::tempdir().unwrap();
    std::env::set_var("JISHU_HUB_HOME", home.path());
    let h = Harness::new();

    let lead = crate::agent_runtime::lead_workspace_dir()
        .to_string_lossy()
        .to_string();
    assert!(
        h.svc.is_task_session(&lead, "pending-abc"),
        "主智能体工作目录里的会话（临时键也算）"
    );
    assert!(
        h.svc.is_task_session(&lead, "sess-real-id"),
        "主智能体工作目录里的会话（真实会话号）"
    );
    // 目录判定对大小写、斜杠方向不敏感（`is_lead_workspace` 的口径）。
    let flipped = lead.replace('/', "\\");
    assert!(h.svc.is_task_session(&flipped, "sess-any"));
    assert!(
        !h.svc.is_task_session(PROJECT_A, "sess-regular"),
        "项目目录里的普通会话不是任务会话"
    );

    std::env::remove_var("JISHU_HUB_HOME");
}

/// 步骤的会话：档案里记着会话号的（真实号）、引擎追踪着的临时键 → 是任务会话；
/// 同一项目里跟任务无关的会话 → 不是。
#[test]
fn step_sessions_are_task_sessions() {
    let h = Harness::new();
    let task = sample_task("t-task", TaskStatus::Active);
    h.store
        .insert_task(&task, &TaskContext::default())
        .expect("建任务");
    let mut step = sample_step("t-task-s1", "t-task", StepStatus::Running);
    step.session_id = Some("cc-sess-step-real".to_string());
    h.store.insert_step(&step).expect("建步骤");

    assert!(
        h.svc.is_task_session(PROJECT_A, "cc-sess-step-real"),
        "档案里记了会话号的步骤会话"
    );
    // 引擎拉起的步骤会话：真实会话号到手前拿临时键追踪（step_for_session 走内存追踪）。
    h.svc.track(
        "pending-engine-step",
        "t-task",
        Some("t-task-s1"),
        Role::Executor,
        false,
    );
    assert!(
        h.svc.is_task_session(PROJECT_A, "pending-engine-step"),
        "引擎追踪着的步骤会话（临时键）"
    );
    assert!(
        !h.svc.is_task_session(PROJECT_A, "pending-not-tracked"),
        "项目里没人追踪的临时键不是任务会话"
    );
    assert!(
        !h.svc.is_task_session(PROJECT_A, "cc-sess-other"),
        "同项目里跟任务无关的会话不是任务会话"
    );
}
