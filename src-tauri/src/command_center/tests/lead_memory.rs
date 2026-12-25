//! 主会话（分派者会话）注入记忆该看哪些项目——**记忆集合**（v0.10.3 需求12 批次02 反馈开了头：任务（主）
//! 会话压缩过了，「记忆追踪」却没有一笔——核出主会话跑在 hub 自己的分派者目录里，按「全局 + 当前项目」
//! 取记忆时三层全空，从未被注入过；批次03 按用户裁决把「取第一个」扩成集合，了结 D(需求12)-1）。
//!
//! - 纯函数 `talk::lead_memory_projects` 定口径：范围所选 ∪ 步骤所在（去重、跳过默认空间的步骤）；范围不限、
//!   步骤也没落地 → 空集合（批次02 的「已知项目首个非默认空间」退路不再走）。
//! - `CommandCenterService::lead_memory_projects_for` 按会话号认任务：运行态追踪（临时键 / 真实号，
//!   分派者且无步骤）→ 档案库 `dispatcher_session_id`（重启后运行态是空的）；执行者的键、无关键 → 空。
//! - 哪一笔带集合里的哪几个（只补新加入的 / 全集合）在 `memory_inject` 的用例里盖。

use super::support::{sample_step, sample_task, Harness, PROJECT_A, PROJECT_B};
use crate::command_center::launcher::Role;
use crate::command_center::model::*;
use crate::command_center::talk::lead_memory_projects;

fn default_space() -> String {
    crate::project::default_workspace_root()
        .to_string_lossy()
        .to_string()
}

/// 口径：范围在前、步骤在后，去重；步骤落在默认空间的不算；范围里显式写了默认空间的照取；只有空白 → 空。
/// 默认空间按 `hub_home()` 算，别的用例会改 `JISHU_HUB_HOME`——持环境锁整段跑，口径才稳。
#[test]
fn lead_memory_projects_merges_scope_and_steps_dedup_and_skips_default_space_steps() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let space = default_space();
    // 只选了范围：集合 = 所选项目
    assert_eq!(
        lead_memory_projects(&[PROJECT_B.to_string()], &[]),
        vec![PROJECT_B.to_string()],
        "范围所选"
    );
    // 范围不限、步骤落地：集合 = 步骤所在项目去重（1/2/3 在 A、4/5 在 B → {A, B}）
    assert_eq!(
        lead_memory_projects(
            &[],
            &[
                PROJECT_A.to_string(),
                PROJECT_A.to_string(),
                PROJECT_A.to_string(),
                PROJECT_B.to_string(),
                PROJECT_B.to_string(),
            ]
        ),
        vec![PROJECT_A.to_string(), PROJECT_B.to_string()],
        "步骤所在项目去重并入"
    );
    // 范围在前、步骤在后，重复的不再进
    assert_eq!(
        lead_memory_projects(
            &[PROJECT_B.to_string()],
            &[PROJECT_A.to_string(), PROJECT_B.to_string()]
        ),
        vec![PROJECT_B.to_string(), PROJECT_A.to_string()],
        "范围在前、步骤在后"
    );
    // 步骤落在默认空间的不算；范围里显式写了默认空间的照取
    assert_eq!(
        lead_memory_projects(&[], &[space.clone(), PROJECT_A.to_string()]),
        vec![PROJECT_A.to_string()],
        "默认空间的步骤不算"
    );
    assert_eq!(
        lead_memory_projects(std::slice::from_ref(&space), &[PROJECT_B.to_string()]),
        vec![space.clone(), PROJECT_B.to_string()],
        "范围里的默认空间照取"
    );
    // 空白串当没有；同一个项目带不带尾部斜杠算一个
    assert_eq!(
        lead_memory_projects(&["  ".to_string()], &[]),
        Vec::<String>::new()
    );
    assert_eq!(
        lead_memory_projects(&["D:/work/alpha/".to_string()], &[PROJECT_A.to_string()]),
        vec!["D:/work/alpha/".to_string()],
        "尾部斜杠不重复"
    );
    // 什么都没有 → 空集合（照旧不注入）
    assert_eq!(lead_memory_projects(&[], &[]), Vec::<String>::new());
    assert_eq!(
        lead_memory_projects(&[], std::slice::from_ref(&space)),
        Vec::<String>::new(),
        "只有默认空间的步骤 → 空"
    );
}

/// 按会话号认任务：引擎预分配的临时键、解析出的真实号都认（运行态追踪）；执行者的键、
/// 无关键 → 空；重启后运行态是空的 → 按档案 dispatcher_session_id。
#[tokio::test]
#[allow(clippy::await_holding_lock)] // 同既有用例：环境锁整段持有（默认空间按 hub_home 算，别的用例会改它），跨 await 是有意的
async fn lead_memory_projects_for_resolves_pending_key_real_id_and_after_restart() {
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
                known_projects: Vec::new(),
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");
    let only_b = || vec![PROJECT_B.to_string()];

    // 任务发起 / 引擎问主智能体：临时键先登记再发起（begin_lead_turn_new_session / track_ask 同款）
    h.svc
        .track("pending-lead-mem", "t-mem", None, Role::Dispatcher, false);
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-lead-mem").await,
        only_b(),
        "临时键按运行态追踪认任务"
    );
    // 真实号到手后按真实号追踪
    h.svc
        .track("real-lead-mem", "t-mem", None, Role::Dispatcher, true);
    assert_eq!(
        h.svc.lead_memory_projects_for("real-lead-mem").await,
        only_b(),
        "真实号按运行态追踪认任务"
    );
    // 执行者的键不是主会话；没人追踪的键 → 空
    h.svc.track(
        "pending-step-mem",
        "t-mem",
        Some("t-mem-s1"),
        Role::Executor,
        false,
    );
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-step-mem").await,
        Vec::<String>::new()
    );
    assert_eq!(
        h.svc.lead_memory_projects_for("nobody-home").await,
        Vec::<String>::new()
    );
    assert_eq!(
        h.svc.lead_memory_projects_for("  ").await,
        Vec::<String>::new()
    );

    // 重启：运行态清空，档案里的 dispatcher_session_id 还认得出
    h.store
        .set_task_dispatcher_session("t-mem", "real-lead-mem")
        .expect("记分派者会话号");
    let reopened = h.reopen();
    assert_eq!(
        reopened.svc.lead_memory_projects_for("real-lead-mem").await,
        only_b(),
        "重启后按档案认任务"
    );
}

/// 范围不限的任务：步骤落地后集合 = 步骤所在项目（去重、跳过默认空间），每次现算——方案落地 / 调整方案后
/// 下一句就对得上；没选范围、步骤也没落地 → 空集合（批次02 的「已知项目首个非默认空间」退路不再走，
/// 已知项目里有别的项目也不带）。
#[tokio::test]
#[allow(clippy::await_holding_lock)] // 同上：环境锁整段持有
async fn lead_memory_projects_for_unscoped_task_merges_step_projects() {
    let _guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let h = Harness::new();
    let space = default_space();
    // 已知项目里有 A：批次02 会拿它当记忆项目；批次03 不再——没选范围、步骤没落地 → 空
    let task = sample_task("t-known", TaskStatus::Active);
    h.store
        .insert_task(
            &task,
            &TaskContext {
                known_projects: vec![KnownProject {
                    path: PROJECT_A.to_string(),
                    name: "alpha".to_string(),
                }],
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");
    h.svc
        .track("pending-known", "t-known", None, Role::Dispatcher, false);
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-known").await,
        Vec::<String>::new(),
        "没选范围、步骤没落地：空集合，不看已知项目"
    );

    // 方案落地：步骤 1/2/3 在 A、4/5 在 B、另一步在默认空间 → 集合 {A, B}，按步骤顺序
    for (id, project) in [
        ("t-known-s1", PROJECT_A),
        ("t-known-s2", PROJECT_A),
        ("t-known-s3", PROJECT_A),
        ("t-known-s4", PROJECT_B),
        ("t-known-s5", PROJECT_B),
        ("t-known-s6", space.as_str()),
    ] {
        let mut step = sample_step(id, "t-known", StepStatus::Queued);
        step.project_path = project.to_string();
        h.store.insert_step(&step).expect("进步骤");
    }
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-known").await,
        vec![PROJECT_A.to_string(), PROJECT_B.to_string()],
        "步骤落地后并入集合，默认空间的那步不算"
    );

    // 调整方案：A 的步骤都删了 → 集合只剩 B（每次现算）
    let conn = h.store.connect().expect("连档案库");
    for id in ["t-known-s1", "t-known-s2", "t-known-s3"] {
        conn.execute("DELETE FROM steps WHERE id = ?1", [id])
            .expect("删步骤");
    }
    drop(conn);
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-known").await,
        vec![PROJECT_B.to_string()],
        "调整方案后按此刻的步骤算"
    );

    // 只有默认空间的步骤 → 空（照旧分派者目录，什么都不带）
    let only_space = sample_task("t-space", TaskStatus::Active);
    h.store
        .insert_task(
            &only_space,
            &TaskContext {
                known_projects: Vec::new(),
                known_agents: Vec::new(),
            },
        )
        .expect("建任务");
    let mut step = sample_step("t-space-s1", "t-space", StepStatus::Queued);
    step.project_path = space.clone();
    h.store.insert_step(&step).expect("进步骤");
    h.svc
        .track("pending-space", "t-space", None, Role::Dispatcher, false);
    assert_eq!(
        h.svc.lead_memory_projects_for("pending-space").await,
        Vec::<String>::new()
    );
}

/// 接线守卫（R12B-04 / R12C-）：发送本体 `send_turn` 在分派者目录的会话上经门面解析记忆集合（引擎那条路与
/// 人在主会话说话都经它），两处拼后缀都把它交给 `compose_tool_message` → `compose_suffix`；门面只转给
/// 服务，不自己认任务。守的是「一处收口」不被后来的改动绕开。
#[test]
fn send_turn_resolves_the_lead_memory_projects_and_hands_it_to_both_compose_sites() {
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
        turn.contains("lead_memory_projects_for_send(&app, session_id.as_deref(), &project_path)"),
        "发送本体按会话号解析记忆集合"
    );
    assert_eq!(
        turn.matches("compose_tool_message(").count(),
        2,
        "已有进程 / 新拉进程两处拼后缀"
    );
    for site in turn.split("compose_tool_message(").skip(1) {
        let args = site.split("&equip_block").next().unwrap_or_default();
        assert!(
            args.contains("&memory_projects,"),
            "两处都把记忆集合传下去：{args}"
        );
    }
    let resolver = chat
        .split("async fn lead_memory_projects_for_send(")
        .nth(1)
        .and_then(|rest| rest.split("\n}").next())
        .expect("找到解析函数");
    assert!(
        resolver.contains("is_lead_workspace(project_path)"),
        "只在会话项目是分派者目录时才问指挥台"
    );
    assert!(resolver.contains("command_center::lead_memory_projects(app, sid)"));
    let compose = chat
        .split("fn compose_tool_message(")
        .nth(1)
        .and_then(|rest| rest.split("\n}\n").next())
        .expect("找到 compose_tool_message 本体");
    assert!(
        compose.contains("compose_suffix(") && compose.contains("memory_projects,"),
        "拼后缀时记忆集合进 compose_suffix"
    );

    let facade = include_str!("../../commands/command_center/lead_talk.rs");
    assert!(
        facade.contains("lead_memory_projects_for(session_key)"),
        "门面只转给服务"
    );
}
