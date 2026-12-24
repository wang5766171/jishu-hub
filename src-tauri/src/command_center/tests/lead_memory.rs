//! 主会话（分派者会话）注入记忆该看哪个项目（v0.10.3 需求12 批次02 反馈：任务（主）会话压缩过了，
//! 「记忆追踪」却没有一笔——核出主会话跑在 hub 自己的分派者目录里，按「全局 + 当前项目」取记忆时
//! 三层全空，从未被注入过）。
//!
//! - 纯函数 `talk::lead_memory_project` 定口径：任务范围首个 → 已知项目里首个不是默认空间的 → `None`。
//! - `CommandCenterService::lead_memory_project_for` 按会话号认任务：运行态追踪（临时键 / 真实号，
//!   分派者且无步骤）→ 档案库 `dispatcher_session_id`（重启后运行态是空的）；执行者的键、无关键 → `None`。

use super::support::{sample_task, Harness, PROJECT_A, PROJECT_B};
use crate::command_center::launcher::Role;
use crate::command_center::model::*;
use crate::command_center::talk::lead_memory_project;

fn known(paths: &[&str]) -> Vec<KnownProject> {
    paths
        .iter()
        .map(|path| KnownProject {
            path: (*path).to_string(),
            name: std::path::Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default(),
        })
        .collect()
}

fn default_space() -> String {
    crate::project::default_workspace_root()
        .to_string_lossy()
        .to_string()
}

/// 口径：范围首个优先；范围不限 → 已知项目里跳过默认空间取首个；只有默认空间 / 什么都没有 → `None`。
/// 默认空间按 `hub_home()` 算，别的用例会改 `JISHU_HUB_HOME`——持环境锁整段跑，口径才稳。
#[test]
fn lead_memory_project_scope_first_then_known_non_default_then_none() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // 范围限定了：范围首个，已知项目不参与
    assert_eq!(
        lead_memory_project(&[PROJECT_B.to_string()], &known(&[PROJECT_A])),
        Some(PROJECT_B.to_string()),
        "范围首个"
    );
    // 范围里显式写了默认空间：那是人选的项目，照取
    let space = default_space();
    assert_eq!(
        lead_memory_project(std::slice::from_ref(&space), &known(&[PROJECT_A])),
        Some(space.clone()),
        "范围里的默认空间照取"
    );
    // 范围不限：已知项目里首个不是默认空间的
    assert_eq!(
        lead_memory_project(&[], &known(&[&space, PROJECT_A, PROJECT_B])),
        Some(PROJECT_A.to_string()),
        "已知项目首个非默认空间"
    );
    // 只有默认空间 / 什么都没有 → None（调用方照旧按分派者目录）
    assert_eq!(lead_memory_project(&[], &known(&[&space])), None);
    assert_eq!(lead_memory_project(&[], &[]), None);
    // 范围里只有空白串 → 当没有
    assert_eq!(lead_memory_project(&["  ".to_string()], &[]), None);
}

/// 按会话号认任务：引擎预分配的临时键、解析出的真实号都认（运行态追踪）；执行者的键、
/// 无关键 → None；重启后运行态是空的 → 按档案 dispatcher_session_id。
#[tokio::test]
#[allow(clippy::await_holding_lock)] // 同既有用例：环境锁整段持有（默认空间按 hub_home 算，别的用例会改它），跨 await 是有意的
async fn lead_memory_project_for_resolves_pending_key_real_id_and_after_restart() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let h = Harness::new();
    let mut task = sample_task("t-mem", TaskStatus::Active);
    task.project_scope = vec![PROJECT_B.to_string()];
    h.store
        .insert_task(
            &task,
            &TaskContext {
                known_projects: known(&[PROJECT_A]),
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");

    // 任务发起 / 引擎问主智能体：临时键先登记再发起（begin_lead_turn_new_session / track_ask 同款）
    h.svc
        .track("pending-lead-mem", "t-mem", None, Role::Dispatcher, false);
    assert_eq!(
        h.svc.lead_memory_project_for("pending-lead-mem").await,
        Some(PROJECT_B.to_string()),
        "临时键按运行态追踪认任务"
    );
    // 真实号到手后按真实号追踪
    h.svc
        .track("real-lead-mem", "t-mem", None, Role::Dispatcher, true);
    assert_eq!(
        h.svc.lead_memory_project_for("real-lead-mem").await,
        Some(PROJECT_B.to_string()),
        "真实号按运行态追踪认任务"
    );
    // 执行者的键不是主会话；没人追踪的键 → None
    h.svc.track(
        "pending-step-mem",
        "t-mem",
        Some("t-mem-s1"),
        Role::Executor,
        false,
    );
    assert_eq!(
        h.svc.lead_memory_project_for("pending-step-mem").await,
        None
    );
    assert_eq!(h.svc.lead_memory_project_for("nobody-home").await, None);
    assert_eq!(h.svc.lead_memory_project_for("  ").await, None);

    // 重启：运行态清空，档案里的 dispatcher_session_id 还认得出
    h.store
        .set_task_dispatcher_session("t-mem", "real-lead-mem")
        .expect("记分派者会话号");
    let reopened = h.reopen();
    assert_eq!(
        reopened.svc.lead_memory_project_for("real-lead-mem").await,
        Some(PROJECT_B.to_string()),
        "重启后按档案认任务"
    );
}

/// 范围不限的任务：取已知项目里首个非默认空间；只有默认空间 → None（照旧分派者目录）。
#[tokio::test]
#[allow(clippy::await_holding_lock)] // 同上：环境锁整段持有
async fn lead_memory_project_for_unscoped_task_uses_known_projects() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let h = Harness::new();
    let task = sample_task("t-known", TaskStatus::Active);
    let space = default_space();
    h.store
        .insert_task(
            &task,
            &TaskContext {
                known_projects: known(&[&space, PROJECT_B]),
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");
    h.svc
        .track("pending-known", "t-known", None, Role::Dispatcher, false);
    assert_eq!(
        h.svc.lead_memory_project_for("pending-known").await,
        Some(PROJECT_B.to_string())
    );

    let only_space = sample_task("t-space", TaskStatus::Active);
    h.store
        .insert_task(
            &only_space,
            &TaskContext {
                known_projects: known(&[&space]),
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");
    h.svc
        .track("pending-space", "t-space", None, Role::Dispatcher, false);
    assert_eq!(h.svc.lead_memory_project_for("pending-space").await, None);
}

/// 接线守卫（R12B-04）：发送本体 `send_turn` 在分派者目录的会话上经门面解析记忆项目（引擎那条路与
/// 人在主会话说话都经它），两处拼后缀都把它交给 `compose_tool_message` → `compose_suffix`；门面只转给
/// 服务，不自己认任务。守的是「一处收口」不被后来的改动绕开。
#[test]
fn send_turn_resolves_the_lead_memory_project_and_hands_it_to_both_compose_sites() {
    let chat = include_str!("../../chat.rs");
    let turn = chat
        .split("pub(crate) async fn send_turn(")
        .nth(1)
        .and_then(|rest| {
            rest.split("pub(crate) async fn worktree_notice_block(")
                .next()
        })
        .expect("找到 send_turn 本体");
    assert!(
        turn.contains("lead_memory_project_for_send(&app, session_id.as_deref(), &project_path)"),
        "发送本体按会话号解析记忆项目"
    );
    assert_eq!(
        turn.matches("compose_tool_message(").count(),
        2,
        "已有进程 / 新拉进程两处拼后缀"
    );
    for site in turn.split("compose_tool_message(").skip(1) {
        let args = site.split("&equip_block").next().unwrap_or_default();
        assert!(
            args.contains("memory_project.as_deref()"),
            "两处都把记忆项目传下去：{args}"
        );
    }
    let resolver = chat
        .split("async fn lead_memory_project_for_send(")
        .nth(1)
        .and_then(|rest| rest.split("\n}").next())
        .expect("找到解析函数");
    assert!(
        resolver.contains("is_lead_workspace(project_path)"),
        "只在会话项目是分派者目录时才问指挥台"
    );
    assert!(resolver.contains("command_center::lead_memory_project(app, sid)"));
    let compose = chat
        .split("fn compose_tool_message(")
        .nth(1)
        .and_then(|rest| rest.split("\n}\n").next())
        .expect("找到 compose_tool_message 本体");
    assert!(
        compose.contains("compose_suffix(") && compose.contains("memory_project,"),
        "拼后缀时记忆项目进 compose_suffix"
    );

    let facade = include_str!("../../commands/command_center/lead_talk.rs");
    assert!(
        facade.contains("lead_memory_project_for(session_key)"),
        "门面只转给服务"
    );
}
