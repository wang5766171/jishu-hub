//! 「引擎请模型做事」的话术搬进模板前后的逐字节对照（搬法照 task-talk 文件化的先例）。
//!
//! 输入矩阵覆盖每一种轮次 × 分支组合（执行者方式、项目范围、纠正说明、收尾方式、
//! 审批/提问、处置的四种 trigger 等）。话术还在代码里的那一步先把同一矩阵渲染出的
//! 整段落盘到 `fixtures/task-prompts/`；搬进 `resources/prompts/task-*.md` 之后同一
//! 矩阵重新渲染，逐字节必须一字不差——那一步只改存放位置和拼法，不改任何一个字。

use super::support::{EXECUTOR, PROJECT_A, PROJECT_B};
use crate::command_center::batches::BatchRecord;
use crate::command_center::handle::{handle_prompt, HandleTrigger};
use crate::command_center::model::*;
use crate::command_center::prompts;
use crate::command_center::prompts::{ApprovalArgs, ApprovalKind, ExamArgs, ExamKind, TurnKind};

const GOAL: &str = "给 alpha 项目补上登录功能";
const ACCEPTANCE: &str = "登录接口有测试";

/// 一个用例：夹具文件名 + 渲染出的整段话术。
fn cases() -> Vec<(&'static str, String)> {
    let mut out: Vec<(&'static str, String)> = Vec::new();
    let task = sample_task(Tier::FullAuto);
    let step = sample_step();

    // ── 分派者·首次出方案：统一/分步 × 限定/未限定 × 纠正/无 × 空清单 ──
    let projects_all = vec![
        KnownProject {
            path: PROJECT_A.into(),
            name: "alpha".into(),
        },
        KnownProject {
            path: PROJECT_B.into(),
            name: "beta".into(),
        },
    ];
    let agents_two = vec![EXECUTOR.to_string(), "other-agent".to_string()];
    let agents_solo = [EXECUTOR.to_string()];
    let projects_locked = vec![KnownProject {
        path: PROJECT_B.into(),
        name: "beta".into(),
    }];
    let exam = |kind, acceptance, projects, locked, agents, corrective| {
        dispatcher_exam(
            kind,
            GOAL,
            acceptance,
            "",
            &[],
            &[],
            projects,
            locked,
            agents,
            corrective,
        )
    };
    out.push((
        "dispatch-open",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "dispatch-open-corrective",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_all,
            false,
            &agents_two,
            Some("步骤「s2」的项目「D:/elsewhere」不在可用项目清单里"),
        ),
    ));
    out.push((
        "dispatch-locked",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_locked,
            true,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "dispatch-empty-projects",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &[],
            false,
            &agents_two,
            None,
        ),
    ));
    // v0.10.2 需求15（02 第 7 节）：没限定范围且清单有上限——【可用项目】末尾说一句
    // 「另有 M 个项目没有列出」。走 `prompts::dispatcher_exam` 直拼：`exam` 那个包装不带个数。
    out.push((
        "dispatch-capped-projects",
        prompts::dispatcher_exam(
            ExamKind::Initial,
            &ExamArgs {
                task_id: "t",
                goal: GOAL,
                acceptance: Some(ACCEPTANCE),
                instruction: "",
                current: &[],
                history: &[],
                projects: &projects_all,
                projects_locked: false,
                projects_omitted: 40,
                default_executor: EXECUTOR,
                recommendations: "",
                known_agents: &agents_two,
                corrective: None,
                since_seen: "",
                worktree: false,
                integration_branch: "",
            },
        ),
    ));
    out.push((
        "dispatch-no-acceptance",
        exam(
            ExamKind::Initial,
            None,
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "dispatch-others",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "dispatch-no-others",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_all,
            false,
            &agents_solo,
            None,
        ),
    ));
    out.push((
        "dispatch-locked-corrective",
        exam(
            ExamKind::Initial,
            Some(ACCEPTANCE),
            &projects_locked,
            true,
            &agents_two,
            Some("方案里没有任何步骤"),
        ),
    ));
    // v0.10.3 需求1：【执行者推荐】段——数据集按角色算排序，考卷带它。
    // 数据走 `agent_dataset` 的真函数（记账 → 读出 → 排序），不手拼行。
    let recommendation_records = vec![super::super::agent_dataset::RecordRow {
        agent_id: "other-agent".into(),
        previous_agent: None,
        role_tag: "代码审核".into(),
        kind: super::super::agent_dataset::KIND_DISPATCH.into(),
        source: Some("named".into()),
        at: 1_700_000_000_000,
    }];
    let recommendation_tags = vec![
        super::super::agent_dataset::AgentTagRow {
            agent_id: "other-agent".into(),
            tag: "代码审核".into(),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
        },
        super::super::agent_dataset::AgentTagRow {
            agent_id: EXECUTOR.into(),
            tag: "代码审核".into(),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
        },
    ];
    let recommendation_lines =
        prompts::agent_recommendations_seg(&super::super::agent_dataset::recommendation_lines(
            &super::super::agent_dataset::recommend_executors(
                &recommendation_records,
                &recommendation_tags,
                &agents_two,
            ),
            EXECUTOR,
        ));
    out.push((
        "dispatch-with-recommendations",
        prompts::dispatcher_exam(
            ExamKind::Initial,
            &ExamArgs {
                task_id: "t",
                goal: GOAL,
                acceptance: Some(ACCEPTANCE),
                instruction: "",
                current: &[],
                history: &[],
                projects: &projects_all,
                projects_locked: false,
                projects_omitted: 0,
                default_executor: EXECUTOR,
                recommendations: &recommendation_lines,
                known_agents: &agents_two,
                corrective: None,
                since_seen: "",
                worktree: false,
                integration_branch: "",
            },
        ),
    ));

    // ── 分派者·调整方案：分步带执行者与产出摘要 / 空方案 / 带纠正 ──
    let mut done = sample_step();
    done.status = StepStatus::Completed;
    done.result_summary = Some("接口写好了".into());
    done.agent_id = Some("other-agent".into());
    let mut queued = sample_step();
    queued.id = "t-s3".into();
    queued.position = 3;
    queued.title = "写测试".into();
    queued.instruction = "补测试".into();
    queued.project_path = PROJECT_B.into();
    queued.status = StepStatus::Queued;
    out.push((
        "replan-steps",
        dispatcher_exam(
            ExamKind::Replan,
            GOAL,
            Some(ACCEPTANCE),
            "测试不用写了",
            &[done, queued.clone()],
            &[],
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "replan-empty",
        dispatcher_exam(
            ExamKind::Replan,
            GOAL,
            Some(ACCEPTANCE),
            "整个方案重来",
            &[],
            &[],
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "replan-corrective",
        dispatcher_exam(
            ExamKind::Replan,
            GOAL,
            Some(ACCEPTANCE),
            "整个方案重来",
            &[queued],
            &[],
            &projects_all,
            false,
            &agents_two,
            Some("步骤 id「s1」重复"),
        ),
    ));

    // ── 分派者·安排下一批：带前两批档案（含空批与失败原因）与纠正 ──
    let mut b1s1 = sample_step();
    b1s1.status = StepStatus::Completed;
    b1s1.result_summary = Some("登录接口与测试都写好了".into());
    let mut b1s2 = sample_step();
    b1s2.id = "t-s2".into();
    b1s2.position = 2;
    b1s2.title = "部署文档".into();
    b1s2.instruction = "补部署文档".into();
    b1s2.status = StepStatus::Failed;
    b1s2.error = Some("文档目录没有权限".into());
    let batch1 = BatchRecord {
        no: 1,
        instruction: Some("先做接口"),
        steps: &[b1s1.clone(), b1s2.clone()],
    };
    let batch2 = BatchRecord {
        no: 2,
        instruction: None,
        steps: &[],
    };
    let history = [batch1, batch2];
    let solo = [BatchRecord {
        no: 1,
        instruction: Some("先做接口"),
        steps: &[b1s1.clone(), b1s2.clone()],
    }];
    out.push((
        "batch-history",
        dispatcher_exam(
            ExamKind::Batch,
            GOAL,
            Some(ACCEPTANCE),
            "补上收尾的文档",
            &[],
            &history,
            &projects_all,
            false,
            &agents_two,
            None,
        ),
    ));
    out.push((
        "batch-corrective",
        dispatcher_exam(
            ExamKind::Batch,
            GOAL,
            Some(ACCEPTANCE),
            "补上收尾的文档",
            &[],
            &solo,
            &projects_locked,
            true,
            &agents_two,
            Some("depends_on 里引用了不存在的 s9"),
        ),
    ));

    // ── 分派者·Worktree 模式开着（v0.10.2 需求16）：【Worktree 模式】段 + 划树的规则 +
    //    输出格式样例带 worktree 字段。三种考卷各一份（调整方案那份带纠正，钉住裁剪次序）。 ──
    let exam_worktree = |kind, corrective| {
        prompts::dispatcher_exam(
            kind,
            &ExamArgs {
                task_id: "t",
                goal: GOAL,
                acceptance: Some(ACCEPTANCE),
                instruction: if kind == ExamKind::Replan {
                    "整个方案重来"
                } else if kind == ExamKind::Batch {
                    "补上收尾的文档"
                } else {
                    ""
                },
                current: &[],
                history: if kind == ExamKind::Batch {
                    &history
                } else {
                    &[]
                },
                projects: &projects_all,
                projects_locked: false,
                projects_omitted: 0,
                default_executor: EXECUTOR,
                recommendations: "",
                known_agents: &agents_two,
                corrective,
                since_seen: "",
                worktree: true,
                integration_branch: "main",
            },
        )
    };
    out.push(("dispatch-worktree", exam_worktree(ExamKind::Initial, None)));
    out.push((
        "replan-worktree-corrective",
        exam_worktree(ExamKind::Replan, Some("步骤 id「s1」重复")),
    ));
    out.push(("batch-worktree", exam_worktree(ExamKind::Batch, None)));

    // ── 分派者·复核：有回复 / 空回复 / 超长回复（截断） ──
    out.push((
        "review-text",
        prompts::review_prompt(&step, &task, "我写好了接口，测试通过", ""),
    ));
    out.push((
        "review-empty",
        prompts::review_prompt(&step, &task, "   \n  ", ""),
    ));
    let long_output = "长".repeat(10_000);
    out.push((
        "review-long",
        prompts::review_prompt(&step, &task, &long_output, ""),
    ));

    // ── 分派者·处置：四种 trigger × 最后一次 × 空回复 × 纠正 ──
    let progress = vec![
        ProgressSnippet {
            at: 900_000,
            kind: "tool_start".into(),
            text: "npm test".into(),
        },
        ProgressSnippet {
            at: 950_000,
            kind: "text".into(),
            text: "测试还在跑".into(),
        },
    ];
    out.push((
        "handle-stuck-progress",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::Stuck { idle_secs: 700 },
            &progress,
            600,
            &["验收".to_string()],
            None,
            false,
            1_000_000,
            &[],
            "",
        ),
    ));
    out.push((
        "handle-stuck-last",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::Stuck { idle_secs: 700 },
            &[],
            600,
            &[],
            None,
            true,
            1_000_000,
            &[],
            "",
        ),
    ));
    out.push((
        "handle-blocked",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::Blocked {
                question: "用哪个口令".into(),
                executor_text: "STEP_RESULT: blocked — 不知道口令".into(),
            },
            &[],
            600,
            &[],
            Some("上一次回复不是要求的 JSON 对象"),
            false,
            1_000_000,
            &[],
            "",
        ),
    ));
    out.push((
        "handle-blocked-empty",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::Blocked {
                question: "用哪个口令".into(),
                executor_text: "  ".into(),
            },
            &[],
            600,
            &[],
            None,
            false,
            1_000_000,
            &[],
            "",
        ),
    ));
    out.push((
        "handle-failed",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::Failed {
                reason: "命令退出了（exit 1）".into(),
                executor_text: "我改到一半，登录接口还没改完。".into(),
            },
            &[],
            600,
            &["验收".to_string(), "清理数据".to_string()],
            None,
            false,
            1_000_000,
            &[],
            "",
        ),
    ));
    out.push((
        "handle-deps",
        handle_prompt(
            &task,
            &step,
            &HandleTrigger::DepsBlocked {
                dep_title: "装依赖".into(),
                happened: "被跳过了",
            },
            &[],
            600,
            &[],
            None,
            false,
            1_000_000,
            &[],
            "",
        ),
    ));

    // ── 分派者·处置（v0.10.2 需求15 批次02 的两种新触发）：被系统中止 / 连续没跑起来，
    // 考卷带「这一步最近的动态」与下游步骤 ──
    let mut retried = sample_step();
    retried.attempt = 3;
    let history = vec![
        "步骤 1「建配置」开始执行（项目：alpha）".to_string(),
        "步骤 1「建配置」这次没有跑起来（进程崩溃），10 秒后自动重试（第 1/2 次）".to_string(),
        "步骤 1「建配置」这次没有跑起来（进程又崩溃），30 秒后自动重试（第 2/2 次）".to_string(),
    ]
    .into_iter()
    .chain(std::iter::once(
        "步骤 1「建配置」已标记为失败：连续 3 次都没有跑起来：进程还是崩溃".to_string(),
    ))
    .collect::<Vec<_>>();
    out.push((
        "handle-interrupted",
        handle_prompt(
            &task,
            &retried,
            &HandleTrigger::Interrupted {
                reason: "智能体仍在执行上一任务，系统把滞留的那一轮停掉了".into(),
            },
            &[],
            600,
            &["验收".to_string()],
            None,
            false,
            1_000_000,
            &history,
            "",
        ),
    ));
    out.push((
        "handle-not-started",
        handle_prompt(
            &task,
            &retried,
            &HandleTrigger::NotStarted {
                reason: "连续 3 次都没有跑起来：进程还是崩溃".into(),
            },
            &[],
            600,
            &[],
            None,
            false,
            1_000_000,
            &history,
            "",
        ),
    ));

    // ── 执行者·步骤指令：三档 × 两种收尾 × 附注 × 前情 ──
    for (tier_name, tier) in [
        ("fullauto", Tier::FullAuto),
        ("smart", Tier::SmartReview),
        ("manual", Tier::ManualReview),
    ] {
        for (report_name, report) in [
            ("text", prompts::StepReport::Text),
            ("tool", prompts::StepReport::Tool),
        ] {
            let mut tiered = sample_task(tier);
            tiered.goal = task.goal.clone();
            out.push((
                Box::leak(format!("executor-{report_name}-{tier_name}").into_boxed_str()),
                prompts::executor_step_prompt(&step, &tiered, "", &[], report),
            ));
        }
    }
    let retry_note = "上一次发送没有成功启动，这是一次自动重试。请照常执行本步骤。";
    out.push((
        "executor-text-note",
        prompts::executor_step_prompt(&step, &task, retry_note, &[], prompts::StepReport::Text),
    ));
    out.push((
        "executor-tool-note",
        prompts::executor_step_prompt(&step, &task, retry_note, &[], prompts::StepReport::Tool),
    ));
    // ── 执行者·Worktree 模式（v0.10.2 需求16）：【工作地点】段；脏树的附注叠在重试附注后面。 ──
    let mut wt_task = sample_task(Tier::FullAuto);
    wt_task.worktree_mode = true;
    wt_task.integration_branch = Some("main".into());
    let mut wt_step = sample_step();
    wt_step.worktree_path = Some("D:/work/app/.jishu-hub/worktrees/1a2b3c4d-s1".into());
    wt_step.worktree_branch = Some("1a2b3c4d-s1".into());
    wt_step.base_commit = Some("0123456789abcdef0123456789abcdef01234567".into());
    out.push((
        "executor-text-worktree",
        prompts::executor_step_prompt(&wt_step, &wt_task, "", &[], prompts::StepReport::Text),
    ));
    let dirty_note = prompts::append_dirty_tree(retry_note);
    out.push((
        "executor-text-worktree-dirty",
        prompts::executor_step_prompt(
            &wt_step,
            &wt_task,
            &dirty_note,
            &[],
            prompts::StepReport::Text,
        ),
    ));
    let mut s3 = sample_step();
    s3.id = "t-s3".into();
    s3.position = 3;
    s3.title = "收尾".into();
    s3.instruction = "写收尾文档".into();
    s3.status = StepStatus::Completed;
    s3.result_summary = Some("文档写好了".into());
    let batch3 = [BatchRecord {
        no: 1,
        instruction: Some("先做接口"),
        steps: &[b1s1, s3],
    }];
    for (report_name, report) in [
        ("text", prompts::StepReport::Text),
        ("tool", prompts::StepReport::Tool),
    ] {
        out.push((
            Box::leak(format!("executor-history-{report_name}").into_boxed_str()),
            prompts::executor_step_prompt(&step, &task, "", &batch3, report),
        ));
    }

    // ── 三档审批：工具审批 / 提问多选 / 大参数截断 / 转述 / 转达 ──
    let approval_view = prompts::RequestView {
        kind: REQUEST_KIND_APPROVAL,
        approval_kind: "command",
        tool: Some("bash"),
        summary: Some("运行测试"),
        prompt: None,
        options: &[],
        allow_multiple: false,
        allow_custom_text: false,
        payload: &serde_json::json!({"command": "cargo test"}),
    };
    let options = vec![
        TapOption {
            id: "a".into(),
            label: "方案甲".into(),
            description: Some("稳妥".into()),
        },
        TapOption {
            id: "b".into(),
            label: "方案乙".into(),
            description: None,
        },
    ];
    let question_view = prompts::RequestView {
        kind: REQUEST_KIND_INTERACTION,
        approval_kind: "",
        tool: None,
        summary: None,
        prompt: Some("用哪个方案？"),
        options: &options,
        allow_multiple: true,
        allow_custom_text: true,
        payload: &serde_json::json!({"prompt": "用哪个方案？"}),
    };
    let big_payload = serde_json::json!({"blob": "x".repeat(10_000)});
    let big_view = prompts::RequestView {
        payload: &big_payload,
        ..approval_view
    };
    let approval = |kind, view, risk, answer| {
        prompts::approval_prompt(
            kind,
            &ApprovalArgs {
                goal: GOAL,
                step_title: &step.title,
                step_instruction: &step.instruction,
                view,
                risk,
                user_answer: answer,
                high_risk_category: "",
            },
        )
    };
    out.push((
        "approval-decide-approval",
        approval(ApprovalKind::Decide, &approval_view, "普通操作", ""),
    ));
    out.push((
        "approval-decide-approval-risk",
        approval(
            ApprovalKind::Decide,
            &approval_view,
            "高风险（推送或改写版本记录）",
            "",
        ),
    ));
    out.push((
        "approval-decide-question",
        approval(ApprovalKind::Decide, &question_view, "普通操作", ""),
    ));
    out.push((
        "approval-decide-big-payload",
        approval(ApprovalKind::Decide, &big_view, "普通操作", ""),
    ));
    out.push((
        "approval-escalate",
        approval(ApprovalKind::Escalate, &question_view, "", ""),
    ));
    // v0.10.3 需求2 后半：全托管高风险同卷，多高风险说明片段（带规则命中的类别名）。
    out.push((
        "approval-escalate-high-risk",
        prompts::approval_prompt(
            ApprovalKind::Escalate,
            &ApprovalArgs {
                goal: GOAL,
                step_title: &step.title,
                step_instruction: &step.instruction,
                view: &approval_view,
                risk: "",
                user_answer: "",
                high_risk_category: "推送或改写版本记录",
            },
        ),
    ));
    out.push((
        "approval-relay",
        approval(
            ApprovalKind::Relay,
            &question_view,
            "",
            "用户选了方案乙，还补了一句：先别动数据库",
        ),
    ));

    // ── 执行者短轮：返工 / 推进 / 续跑 × 两种收尾 × 附注 ──
    for (report_name, report) in [
        ("text", prompts::StepReport::Text),
        ("tool", prompts::StepReport::Tool),
    ] {
        out.push((
            Box::leak(format!("rework-{report_name}").into_boxed_str()),
            prompts::executor_turn_prompt(
                TurnKind::Rework,
                &step,
                "缺登录接口的测试",
                "",
                0,
                "补上登录接口的测试",
                report,
            ),
        ));
        out.push((
            Box::leak(format!("rework-{report_name}-note").into_boxed_str()),
            prompts::executor_turn_prompt(
                TurnKind::Rework,
                &step,
                "上一轮没改完",
                "",
                0,
                "接着把返工做完",
                report,
            ),
        ));
        out.push((
            Box::leak(format!("followup-{report_name}").into_boxed_str()),
            prompts::executor_turn_prompt(
                TurnKind::FollowUp { who: "用户" },
                &step,
                "",
                "先别动数据库，只改接口",
                0,
                "",
                report,
            ),
        ));
        // B2-R3：主会话让接着做 / 给步骤补话的第一行写「主会话」；人在界面上点「推进」的写「用户」。
        out.push((
            Box::leak(format!("followup-{report_name}-lead").into_boxed_str()),
            prompts::executor_turn_prompt(
                TurnKind::FollowUp { who: "主会话" },
                &step,
                "",
                "先别动数据库，只改接口",
                0,
                "",
                report,
            ),
        ));
        out.push((
            Box::leak(format!("resume-{report_name}").into_boxed_str()),
            prompts::executor_turn_prompt(
                TurnKind::Resume,
                &step,
                "",
                "",
                90,
                "换一种做法，先看日志",
                report,
            ),
        ));
    }

    out
}

/// 薄封装：按考卷参数填一份 `ExamArgs` 再渲染。
#[allow(clippy::too_many_arguments)]
fn dispatcher_exam(
    kind: ExamKind,
    goal: &str,
    acceptance: Option<&str>,
    instruction: &str,
    current: &[Step],
    history: &[BatchRecord<'_>],
    projects: &[KnownProject],
    projects_locked: bool,
    known_agents: &[String],
    corrective: Option<&str>,
) -> String {
    prompts::dispatcher_exam(
        kind,
        &ExamArgs {
            task_id: "t",
            goal,
            acceptance,
            instruction,
            current,
            history,
            projects,
            projects_locked,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents,
            corrective,
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    )
}

fn sample_step() -> Step {
    Step::new(
        "t-s1".into(),
        "t",
        2,
        "写登录接口".into(),
        "在 alpha 里实现 POST /login".into(),
        PROJECT_A.into(),
        vec![],
        None,
        1,
    )
}

fn sample_task(tier: Tier) -> Task {
    Task {
        id: "t".into(),
        title: "登录".into(),
        goal: GOAL.into(),
        acceptance: Some(ACCEPTANCE.into()),
        project_scope: vec![],
        tier,
        status: TaskStatus::Active,
        dispatcher_agent_id: "d".into(),
        dispatcher_provider: None,
        dispatcher_model: None,
        dispatcher_session_id: None,
        executor_agent_id: Some(EXECUTOR.into()),
        executor_provider: None,
        executor_model: None,
        executor_mode: ExecutorMode::Unified,
        plan_summary: None,
        auto_run: false,
        plan_confirmed: true,
        plan_revision: 0,
        last_plan_issue: None,
        worktree_mode: false,
        integration_branch: None,
        created_at: 1,
        updated_at: 1,
        finished_at: None,
    }
}

/// 话术搬进 `resources/prompts/task-*.md` 之后，同一个输入矩阵渲染出的整段与搬之前
/// 落盘的夹具逐字节相同（对照文件检出时换行可能是 CRLF：按 LF 比）；渲染结果里也不
/// 允许残留 `{{`（占位符与裁剪标记都要填掉 / 去掉）。
#[test]
fn snapshots_read_exactly_as_before_templates() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/task-prompts");
    for (name, got) in cases() {
        let want = std::fs::read_to_string(dir.join(format!("{name}.txt")))
            .unwrap_or_else(|e| panic!("读夹具 {name}.txt 失败：{e}"));
        let want = want.replace("\r\n", "\n");
        assert_eq!(got, want, "{name} 搬进模板后的话术与搬之前不同");
        assert!(!got.contains("{{"), "{name} 渲染结果残留占位符 / 裁剪标记");
    }
}

/// 夹具目录里没有孤儿（每个夹具都被上面的对照用着——删用例不删夹具会悄悄烂掉）。
#[test]
fn snapshot_fixtures_are_all_covered_by_cases() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/task-prompts");
    let mut covered: Vec<String> = cases()
        .into_iter()
        .map(|(name, _)| format!("{name}.txt"))
        .collect();
    covered.sort();
    let mut on_disk: Vec<String> = std::fs::read_dir(&dir)
        .expect("读夹具目录")
        .filter_map(|entry| {
            let name = entry.expect("读夹具项").file_name().into_string().ok()?;
            name.ends_with(".txt").then_some(name)
        })
        .collect();
    on_disk.sort();
    assert_eq!(covered, on_disk, "夹具与用例要对得上");
}

/// 去重之后不许再抄回去：处置判定规则里那三句在全部在册话术里各只出现在自己的公共段文件里。
/// 上面的逐字节对照证明的是「渲染结果没变」，这条守的是「模板里确实不再重复」。
#[test]
fn shared_rule_sentences_live_in_one_prompt_file_only() {
    for (sentence, home) in [
        ("选 interrupt，写清楚让它怎么继续", "task-rule-interrupt"),
        ("选 escalate，把理由写清楚", "task-rule-escalate"),
        ("选 instruct，把话说具体", "task-rule-instruct"),
    ] {
        let holders: Vec<&str> = crate::agent::internal_prompts::registered_prompts()
            .iter()
            .filter(|prompt| prompt.body_raw().contains(sentence))
            .map(|prompt| prompt.id)
            .collect();
        assert_eq!(holders, vec![home], "「{sentence}」应当只在 {home} 里");
    }
    // 智能审核 / 人工审核那一句在执行者考卷里只有一份（两个档的差别是填进去的）。
    let executor = crate::agent::internal_prompts::PROMPT_TASK_EXECUTOR.body_raw();
    assert_eq!(executor.matches("会由任务分派者").count(), 1, "{executor}");
    assert!(executor.contains("{{tier_handoff}}"), "{executor}");
    // 处置考卷里执行者最后的回复那一块也只画一次（受阻 / 失败两种状况引用同一份）。
    let handle = crate::agent::internal_prompts::PROMPT_TASK_HANDLE.body_raw();
    assert_eq!(
        handle.matches("【执行者最后的回复】").count(),
        0,
        "{handle}"
    );
    assert_eq!(
        handle.matches("{{executor_reply_block}}").count(),
        2,
        "{handle}"
    );
}

/// 同族话术并成一份之后，四种步骤附注和三种补话回执逐字不变（对照是并之前各自文件里的那一句）；
/// 成对的变体也不再各自登记。
#[test]
fn notes_and_receipts_read_exactly_as_before_the_merge() {
    use crate::command_center::prompts::{
        instruct_receipt, note_seg, note_seg_with, InstructReceipt, NoteKind,
    };
    for (kind, before) in [
        (
            NoteKind::Retry,
            "上一次发送没有成功启动，这是一次自动重试。请照常执行本步骤。",
        ),
        (
            NoteKind::Resume,
            "上一轮执行没有做完就停了，这一轮是重新执行：接着这个会话做。先确认你已经做到哪一步（已经完成的部分不要重做），再把本步骤做完。",
        ),
        (
            NoteKind::RedoNoReason,
            "用户把这一步改由你重做。先看随这条指令附上的接力说明，了解上一位执行者做到哪了，接着往下做。",
        ),
    ] {
        assert_eq!(note_seg(kind), before, "{kind:?}");
    }
    assert_eq!(
        note_seg_with(NoteKind::Redo, "登录页没做"),
        "用户对上一次执行不满意（登录页没做），这一步改由你重做。先看随这条指令附上的接力说明，了解上一位执行者做到哪了，再把它没做好的地方改对。"
    );
    for (kind, fills, before) in [
        (
            InstructReceipt::Ok,
            vec![("position", "2"), ("title", "写登录接口")],
            "第 2 步「写登录接口」的执行者已收到这句话，会带着它接着做。",
        ),
        (
            InstructReceipt::Missing,
            vec![("step", "9"), ("steps", "第 1 步「甲」、第 2 步「乙」")],
            "这个任务里没有第 9 步。它现在有：第 1 步「甲」、第 2 步「乙」。",
        ),
        (
            InstructReceipt::Failed,
            vec![
                ("position", "2"),
                ("title", "写登录接口"),
                ("reason", "引擎没起来"),
            ],
            "第 2 步「写登录接口」的执行者没收到这句话：引擎没起来",
        ),
    ] {
        assert_eq!(instruct_receipt(kind, &fills), before, "{kind:?}");
    }
    // 并进去的那些不再各自登记（不许再抄回去成第二份）。
    for retired in [
        "task-note-retry",
        "task-note-restart-session",
        "task-note-restart-fresh",
        "task-note-resume",
        "task-note-redo",
        "task-note-redo-no-reason",
        "task-receipt-instruct-missing",
        "task-receipt-instruct-failed",
        "task-completion-text",
        "task-completion-tool",
        "task-reminder-text",
        "task-reminder-tool",
    ] {
        assert!(
            crate::agent::internal_prompts::prompt_body(retired).is_none(),
            "{retired} 已并进同一份话术，不该再单独登记"
        );
    }
}

/// 有意改话术的时候用它把对照夹具整体重写一遍（改完逐份看 diff）；平时不跑。
/// `cargo test --manifest-path src-tauri/Cargo.toml --lib rewrite_snapshot_fixtures -- --ignored`
#[test]
#[ignore]
fn rewrite_snapshot_fixtures() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/task-prompts");
    for (name, text) in cases() {
        std::fs::write(dir.join(format!("{name}.txt")), text)
            .unwrap_or_else(|e| panic!("写夹具 {name}.txt 失败：{e}"));
    }
}
