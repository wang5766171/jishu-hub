//! 数据类型：落库名 / 中文名 / serde 名称，任务状态推导，设置范围，校验。

use serde_json::json;

use super::support::{request, sample_step, sample_task, EXECUTOR, PROJECT_A};
use crate::command_center::model::*;

#[test]
fn tier_names_roundtrip() {
    let cases = [
        (Tier::FullAuto, "full_auto", "全托管"),
        (Tier::SmartReview, "smart_review", "智能审核"),
        (Tier::ManualReview, "manual_review", "人工审核"),
    ];
    for (value, wire, label) in cases {
        assert_eq!(value.as_str(), wire);
        assert_eq!(Tier::parse(wire), Some(value));
        assert_eq!(value.label(), label);
        assert_eq!(serde_json::to_value(value).unwrap(), json!(wire));
        assert_eq!(
            serde_json::from_str::<Tier>(&format!("\"{wire}\"")).unwrap(),
            value
        );
    }
    assert_eq!(
        serde_json::to_value(Tier::default()).unwrap(),
        json!("full_auto")
    );
    assert!(Tier::parse("FullAuto").is_none());
}

#[test]
fn task_status_names_roundtrip() {
    let cases = [
        (TaskStatus::Pending, "pending", "待分派"),
        (TaskStatus::Dispatching, "dispatching", "分派中"),
        (TaskStatus::Active, "active", "进行中"),
        (TaskStatus::Attention, "attention", "需要处理"),
        (TaskStatus::Done, "done", "已完成"),
        (TaskStatus::Cancelled, "cancelled", "已取消"),
    ];
    for (value, wire, label) in cases {
        assert_eq!(value.as_str(), wire);
        assert_eq!(TaskStatus::parse(wire), Some(value));
        assert_eq!(value.label(), label);
        assert_eq!(serde_json::to_value(value).unwrap(), json!(wire));
    }
    assert!(TaskStatus::parse("").is_none());
}

#[test]
fn step_status_names_and_terminality() {
    let cases = [
        (StepStatus::Queued, "queued", "排队中", false, false),
        (StepStatus::Ready, "ready", "就绪", false, false),
        (StepStatus::Running, "running", "执行中", false, false),
        (StepStatus::Completed, "completed", "已完成", true, false),
        (StepStatus::Failed, "failed", "失败", true, true),
        (StepStatus::Interrupted, "interrupted", "停住", true, true),
        (StepStatus::Blocked, "blocked", "受阻", true, false),
        (StepStatus::Skipped, "skipped", "已跳过", true, true),
        (StepStatus::Cancelled, "cancelled", "已取消", true, true),
    ];
    for (value, wire, label, terminal, dead_end) in cases {
        assert_eq!(value.as_str(), wire);
        assert_eq!(StepStatus::parse(wire), Some(value));
        assert_eq!(value.label(), label);
        assert_eq!(serde_json::to_value(value).unwrap(), json!(wire));
        assert_eq!(value.is_terminal(), terminal, "{wire}");
        assert_eq!(value.is_dead_end(), dead_end, "{wire}");
    }
}

#[test]
fn attention_none_is_the_word_none() {
    let cases = [
        (Attention::None, "none", ""),
        (Attention::Stuck, "stuck", "疑似卡住"),
        (Attention::Blocked, "blocked", "受阻"),
        (Attention::Failed, "failed", "失败"),
        (Attention::ManualReview, "manual_review", "需你答复"),
    ];
    for (value, wire, label) in cases {
        assert_eq!(value.as_str(), wire);
        assert_eq!(Attention::parse(wire), Some(value));
        assert_eq!(value.label(), label);
        assert_eq!(serde_json::to_value(value).unwrap(), json!(wire));
    }
    assert_eq!(Attention::default(), Attention::None);
}

#[test]
fn turn_end_and_request_state_names() {
    for (value, wire) in [
        (TurnEnd::Complete, "complete"),
        (TurnEnd::Aborted, "aborted"),
        (TurnEnd::Error, "error"),
        (TurnEnd::MaxTokens, "max_tokens"),
        (TurnEnd::Handled, "handled"),
    ] {
        assert_eq!(serde_json::to_value(value).unwrap(), json!(wire));
        assert_eq!(
            serde_json::from_str::<TurnEnd>(&format!("\"{wire}\"")).unwrap(),
            value
        );
    }
    for (value, wire, open) in [
        (RequestState::Held, "held", true),
        (RequestState::Auto, "auto", true),
        (RequestState::Decided, "decided", true),
        (RequestState::Escalated, "escalated", true),
        (RequestState::Answered, "answered", true),
        (RequestState::Resolved, "resolved", false),
        (RequestState::Failed, "failed", false),
    ] {
        assert_eq!(value.as_str(), wire);
        assert_eq!(RequestState::parse(wire), Some(value));
        assert_eq!(value.is_open(), open);
    }
}

fn step(id: &str, status: StepStatus) -> Step {
    let mut s = sample_step(id, "t", status);
    s.attention = Attention::None;
    s
}

fn flagged(mut s: Step, attention: Attention) -> Step {
    s.attention = attention;
    s
}

#[test]
fn task_status_before_plan_and_cancelled() {
    assert_eq!(derive_task_status(&[], false, false), TaskStatus::Pending);
    assert_eq!(derive_task_status(&[], true, false), TaskStatus::Pending);
    assert_eq!(
        derive_task_status(&[step("a", StepStatus::Queued)], false, false),
        TaskStatus::Pending
    );
    assert_eq!(
        derive_task_status(&[step("a", StepStatus::Running)], true, true),
        TaskStatus::Cancelled
    );
}

#[test]
fn task_status_is_active_while_work_can_progress() {
    let active = TaskStatus::Active;
    // 刚入方案：都在排队，等着被调度。
    assert_eq!(
        derive_task_status(&[step("a", StepStatus::Queued)], true, false),
        active
    );
    assert_eq!(
        derive_task_status(&[step("a", StepStatus::Ready)], true, false),
        active
    );
    assert_eq!(
        derive_task_status(
            &[
                step("a", StepStatus::Completed),
                step("b", StepStatus::Running)
            ],
            true,
            false
        ),
        active
    );
    // 排队步骤等的依赖还在进行中：不算卡住。
    let mut waiting = step("b", StepStatus::Queued);
    waiting.depends_on = vec!["a".into()];
    assert_eq!(
        derive_task_status(
            &[step("a", StepStatus::Running), waiting.clone()],
            true,
            false
        ),
        active
    );
    // 受阻不是死路：等它的步骤还有希望。
    let blocked = step("a", StepStatus::Blocked);
    assert_eq!(derive_task_status(&[blocked, waiting], true, false), active);
}

#[test]
fn task_status_is_done_when_everything_is_completed_or_skipped() {
    let done = TaskStatus::Done;
    assert_eq!(
        derive_task_status(
            &[
                step("a", StepStatus::Completed),
                step("b", StepStatus::Completed)
            ],
            true,
            false
        ),
        done
    );
    assert_eq!(
        derive_task_status(
            &[
                step("a", StepStatus::Completed),
                step("b", StepStatus::Skipped)
            ],
            true,
            false
        ),
        done
    );
    // 全部完成时，某一步残留的过期注意标记不该把任务拖回「需要处理」。
    assert_eq!(
        derive_task_status(
            &[
                flagged(step("a", StepStatus::Completed), Attention::Stuck),
                step("b", StepStatus::Completed)
            ],
            true,
            false
        ),
        done
    );
}

#[test]
fn task_status_is_attention_when_a_step_needs_a_human() {
    let attention = TaskStatus::Attention;
    // 注意标记优先于「还有步骤在跑」。
    assert_eq!(
        derive_task_status(
            &[
                flagged(step("a", StepStatus::Running), Attention::Stuck),
                step("b", StepStatus::Completed),
                step("c", StepStatus::Queued),
            ],
            true,
            false
        ),
        attention
    );
    // 最后一步失败：所有步骤都到终态了，也必须出现在处理面板里。
    assert_eq!(
        derive_task_status(
            &[
                step("c", StepStatus::Completed),
                flagged(step("a", StepStatus::Failed), Attention::Failed)
            ],
            true,
            false
        ),
        attention
    );
    assert_eq!(
        derive_task_status(
            &[
                flagged(step("a", StepStatus::Completed), Attention::Stuck),
                flagged(step("b", StepStatus::Failed), Attention::Failed)
            ],
            true,
            false
        ),
        attention
    );
}

#[test]
fn task_status_is_attention_when_nobody_can_progress() {
    let attention = TaskStatus::Attention;
    // 最后一步被人打断（用户自己打断的步骤不带注意标记）、没有别的在跑。
    assert_eq!(
        derive_task_status(
            &[
                step("c", StepStatus::Completed),
                step("a", StepStatus::Interrupted)
            ],
            true,
            false
        ),
        attention
    );
    // 排队步骤等的是一个不会再有进展的依赖。
    let mut waiting = step("b", StepStatus::Queued);
    waiting.depends_on = vec!["a".into()];
    assert_eq!(
        derive_task_status(&[step("a", StepStatus::Interrupted), waiting], true, false),
        attention
    );
}

#[test]
fn settings_validate_inclusive_bounds() {
    let ok = CcSettings {
        stuck_threshold_secs: 60,
        max_parallel_steps: 1,
        dispatch_timeout_secs: 60,
        max_auto_handles: 0,
        ..CcSettings::default()
    };
    assert!(ok.validate().is_ok());
    let ok = CcSettings {
        stuck_threshold_secs: 3600,
        max_parallel_steps: 8,
        dispatch_timeout_secs: 1800,
        max_auto_handles: 100,
        ..CcSettings::default()
    };
    assert!(ok.validate().is_ok());
    assert!(CcSettings::default().validate().is_ok());

    let mut bad = CcSettings::default();
    bad.stuck_threshold_secs = 59;
    assert!(bad.validate().unwrap_err().contains("疑似卡住"));
    bad.stuck_threshold_secs = 3601;
    assert!(bad.validate().is_err());
    bad = CcSettings::default();
    bad.max_parallel_steps = 0;
    assert!(bad.validate().unwrap_err().contains("同时执行"));
    bad.max_parallel_steps = 9;
    assert!(bad.validate().is_err());
    bad = CcSettings::default();
    bad.dispatch_timeout_secs = 59;
    assert!(bad.validate().unwrap_err().contains("分派者"));
    bad.dispatch_timeout_secs = 1801;
    assert!(bad.validate().is_err());
    bad = CcSettings::default();
    bad.max_auto_handles = 101;
    assert!(bad.validate().unwrap_err().contains("自动处置次数"));
}

// 设置的 JSON 读写（档案库 `settings` 表）随旧的设置命令一起删了（v0.10.0 一页纸批注第 5 条）：
// 现在只从插件配置面读，那条读路的用例在 `settings.rs` 里。

#[test]
fn create_request_validation() {
    assert!(request(Tier::FullAuto).validate().is_ok());

    let mut req = request(Tier::FullAuto);
    req.goal = "   ".into();
    assert_eq!(req.validate().unwrap_err(), "任务目标不能为空");

    let mut req = request(Tier::FullAuto);
    req.dispatcher_agent_id = "".into();
    assert!(req.validate().unwrap_err().contains("分派者"));

    let mut req = request(Tier::FullAuto);
    req.executor_agent_id = None;
    assert!(req.validate().unwrap_err().contains("执行智能体"));

    let mut req = request(Tier::FullAuto);
    req.project_scope = vec!["D:/elsewhere".into()];
    assert!(req.validate().unwrap_err().contains("没有可用的项目"));

    // 范围用归一化后的路径比对：斜杠方向、末尾斜杠（Windows 下还有大小写）不敏感。
    let mut req = request(Tier::FullAuto);
    req.project_scope = vec![format!("{PROJECT_A}\\")];
    assert!(req.validate().is_ok());
}

#[test]
fn draft_title_is_the_first_goal_line() {
    assert_eq!(
        request(Tier::FullAuto).draft_title(),
        "给 alpha 项目补上登录功能"
    );
    let mut req = request(Tier::FullAuto);
    req.goal = "  第一行标题\n第二行说明  ".into();
    assert_eq!(req.draft_title(), "第一行标题");
    let mut long = request(Tier::FullAuto);
    long.goal = "很".repeat(60);
    assert_eq!(long.draft_title().chars().count(), 40);
    assert!(long.draft_title().ends_with('…'));
}

/// 评审遗留第 12 条：后端给任务起名（`draft_title`）和前端发起中的临时标题
/// （`launchTitleOf`）是同一条规则——目标的第一行，超过 40 个字截到 39 个再加省略号。
/// 这份契约样例两侧共用（前端对照用例在 `src/features/command-center/launch-title-contract.test.ts`，
/// import 同一个 JSON）：哪一侧改了起名规则，那一侧对这份契约的用例就红，想只改一边、
/// 不同步另一边，做不到。
#[test]
fn draft_title_follows_the_contract_shared_with_the_frontend_launch_title() {
    #[derive(serde::Deserialize)]
    struct Sample {
        goal: String,
        expected: String,
    }
    let contract: Vec<Sample> = serde_json::from_str(include_str!(
        "../../../../src/features/command-center/launch-title.contract.json"
    ))
    .expect("契约 JSON 解析");
    assert!(contract.len() >= 5, "契约样例别只放一两个");
    for sample in &contract {
        let mut req = request(Tier::FullAuto);
        req.goal = sample.goal.clone();
        assert_eq!(
            req.draft_title(),
            sample.expected,
            "goal: {:?}",
            sample.goal
        );
    }
}

#[test]
fn paths_normalize_for_comparison() {
    let lower = |s: &str| {
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s.to_string()
        }
    };
    assert_eq!(
        normalize_path(" D:\\Work\\Alpha\\ "),
        lower("D:/Work/Alpha")
    );
    assert_eq!(normalize_path("/srv/app/"), "/srv/app");
    assert_eq!(normalize_path("/srv/app//"), "/srv/app");
    assert_eq!(normalize_path("/srv/App"), lower("/srv/App"));
    assert_eq!(normalize_path(""), "");
}

#[test]
fn truncation_never_splits_a_character() {
    assert_eq!(truncate_chars("abc", 5), "abc");
    assert_eq!(truncate_chars("abc", 3), "abc");
    assert_eq!(truncate_chars("abcdef", 4), "abc…");
    assert_eq!(truncate_chars("一二三四五", 3), "一二…");
    assert_eq!(truncate_chars("", 3), "");
    assert_eq!(truncate_chars("ab", 1), "…");
    assert_eq!(truncate_chars("a", 0), "…");
}

#[test]
fn step_label_uses_position_and_title() {
    let mut s = sample_step("s1", "t", StepStatus::Queued);
    s.position = 3;
    s.title = "写测试".into();
    assert_eq!(s.label(), "步骤 3「写测试」");
}

#[test]
fn answer_value_wire_shapes() {
    assert_eq!(
        serde_json::to_value(AnswerValue::Approve).unwrap(),
        json!("approve")
    );
    assert_eq!(
        serde_json::to_value(AnswerValue::Deny).unwrap(),
        json!("deny")
    );
    assert_eq!(
        serde_json::to_value(AnswerValue::Option("b".into())).unwrap(),
        json!({"option": "b"})
    );
    assert_eq!(
        serde_json::to_value(AnswerValue::Text("按 B 来".into())).unwrap(),
        json!({"text": "按 B 来"})
    );
    assert_eq!(
        serde_json::from_value::<AnswerValue>(json!({"option": "b"})).unwrap(),
        AnswerValue::Option("b".into())
    );
}

#[test]
fn decision_grammar() {
    for (raw, canonical) in [
        ("approve", "approve"),
        (" APPROVED ", "approve"),
        ("Allow", "approve"),
        ("deny", "deny"),
        ("Rejected", "deny"),
        ("option:b", "option:b"),
        (" option: b ", "option:b"),
        ("text: 按 B 来", "text:按 B 来"),
    ] {
        assert_eq!(
            Decision::parse(raw).as_ref().map(Decision::as_str),
            Some(canonical),
            "{raw}"
        );
    }
    assert!(Decision::parse("").is_none());
    assert!(Decision::parse("maybe").is_none());
    assert!(Decision::parse("option:").is_none());

    // 不认识的说法当成自由答复。
    assert_eq!(
        Decision::lenient("按 B 来比较好").as_str(),
        "text:按 B 来比较好"
    );
    assert_eq!(Decision::lenient("deny").as_str(), "deny");

    let approve = Decision::approve();
    let deny = Decision::deny();
    let option = Decision::option(" b ");
    let text = Decision::text("  随便 ");
    assert!(approve.is_approve() && !approve.is_deny());
    assert!(deny.is_deny() && !deny.is_approve());
    assert_eq!(option.option_id(), Some("b"));
    assert_eq!(text.free_text(), Some("随便"));
    assert_eq!(approve.label(), "允许");
    assert_eq!(deny.label(), "拒绝");
    assert_eq!(option.label(), "选择「b」");
    assert_eq!(text.label(), "自由答复：随便");
    assert_eq!(
        Decision::text(&"长".repeat(300)).label().chars().count(),
        5 + 200
    );
}

#[test]
fn dispatcher_turn_kinds() {
    assert_eq!(DispatcherTurn::DISPATCH, "dispatch");
    assert_eq!(DispatcherTurn::REPLAN, "replan");
    assert_eq!(DispatcherTurn::REVIEW, "review");
    assert_eq!(DispatcherTurn::DECIDE, "decide");
    assert_eq!(DispatcherTurn::RELAY, "relay");
    assert!(super::support::request(Tier::FullAuto)
        .known_agents
        .contains(&EXECUTOR.to_string()));
}

#[test]
fn cross_boundary_structs_serialize_snake_case() {
    let value = serde_json::to_value(sample_task("t", TaskStatus::Active)).unwrap();
    let keys: [&str; 24] = [
        "id",
        "title",
        "goal",
        "acceptance",
        "project_scope",
        "tier",
        "status",
        "dispatcher_agent_id",
        "dispatcher_provider",
        "dispatcher_model",
        "dispatcher_session_id",
        "executor_agent_id",
        "executor_provider",
        "executor_model",
        // v0.10.1 需求4：执行者方式（统一 / 分步指定）。
        "executor_mode",
        "plan_summary",
        "auto_run",
        // v0.10.2 需求15：当前是第几版方案（还没有方案时 0）。
        "plan_revision",
        // v0.10.2 需求15 批次02：上一次「调整方案没成功」还挂着才有（查询时从时间线算）。
        "last_plan_issue",
        // v0.10.2 需求16：Worktree 模式与集成分支（建任务时定）。
        "worktree_mode",
        "integration_branch",
        "created_at",
        "updated_at",
        "finished_at",
    ];
    assert_eq!(value.as_object().map(|o| o.len()), Some(keys.len()));
    for key in keys {
        assert!(value.get(key).is_some(), "Task.{key}");
    }
    assert_eq!(value["executor_mode"], json!("unified"));
    assert_eq!(value["tier"], json!("full_auto"));
    assert_eq!(value["status"], json!("active"));
    assert_eq!(value["acceptance"], json!(null));

    let value = serde_json::to_value(sample_step("s", "t", StepStatus::Running)).unwrap();
    let keys: [&str; 37] = [
        "id",
        "task_id",
        "position",
        "title",
        "instruction",
        "project_path",
        "depends_on",
        "agent_id",
        "status",
        "attempt",
        "rework_rounds",
        "session_id",
        "result_summary",
        "error",
        "attention",
        "suspected_stuck",
        "stuck_since",
        "lease_token",
        "lease_at",
        "last_progress_at",
        "started_at",
        "finished_at",
        "created_at",
        "updated_at",
        "recent_progress",
        "batch_no",
        "executor_model",
        // v0.10.2 需求15：这一步指定的服务商 / 模型（空 = 照任务规则）。
        "provider",
        "model",
        // v0.10.2 需求15 批次02：当前没解决的「停下的说明」（没有就是 null）。
        "stop_note",
        // v0.10.2 需求16：这一步的工作树（路径与基点第一次备树时写）与租约归属的实例。
        "worktree_path",
        "worktree_branch",
        "base_commit",
        "worktree_group",
        "lease_owner",
        // v0.10.3 需求10：沿用了谁的会话（被沿用那步的步骤 id；空 = 自己的新会话）。
        "session_from",
        // v0.10.3 需求1：这一步担的角色（主智能体在方案里写的；空 = 没写）。
        "role_tag",
    ];
    assert_eq!(value.as_object().map(|o| o.len()), Some(keys.len()));
    for key in keys {
        assert!(value.get(key).is_some(), "Step.{key}");
    }
    assert_eq!(
        value["executor_model"],
        json!(null),
        "档案里的步骤不带模型（实际用的模型是查询时算出来的）"
    );
    assert_eq!(value["batch_no"], json!(1), "新建的步骤属于第 1 批");
    assert_eq!(
        value["recent_progress"],
        json!([]),
        "档案里的步骤没有最近进展（只在内存里）"
    );
    assert_eq!(value["status"], json!("running"));
    assert_eq!(value["attention"], json!("none"));

    let counters = serde_json::to_value(TaskSummaryCounters::default()).unwrap();
    assert_eq!(
        counters,
        json!({"total_steps": 0, "completed_steps": 0, "running_steps": 0, "attention_steps": 0})
    );
}
