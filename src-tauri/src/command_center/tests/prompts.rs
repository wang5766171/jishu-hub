//! 提示词里的 JSON 提取与解析、方案校验，以及提示词本身的关键内容。

use serde::Deserialize;

use super::support::{request, EXECUTOR, PROJECT_A, PROJECT_B};
use crate::command_center::model::*;
use crate::command_center::prompts;
use crate::command_center::reply_parse::SessionPlan;

#[derive(Debug, Deserialize, PartialEq)]
struct Point {
    x: u32,
}

#[test]
fn extract_takes_the_first_balanced_object() {
    assert_eq!(
        prompts::extract_json_object(r#"{"a":1}"#),
        Some(r#"{"a":1}"#)
    );
    assert_eq!(
        prompts::extract_json_object("说明：\n```json\n{\"a\": {\"b\": 2}}\n```\n完"),
        Some(r#"{"a": {"b": 2}}"#)
    );
    // 字符串里的花括号与转义引号不算数。
    assert_eq!(
        prompts::extract_json_object(r#"前 {"s": "a } { \" b", "t": "}" 后 } 尾"#),
        Some(r#"{"s": "a } { \" b", "t": "}" 后 }"#)
    );
    assert_eq!(prompts::extract_json_object("没有对象"), None);
    assert_eq!(prompts::extract_json_object("{\"没闭合\": 1"), None);
}

#[test]
fn parse_json_skips_prose_with_braces_and_bad_objects() {
    assert_eq!(
        prompts::parse_json::<Point>("废话 {不是 json} 之后 {\"x\": 7}"),
        Some(Point { x: 7 })
    );
    assert_eq!(
        prompts::parse_json::<Point>("```json\n{\"x\": \"不是数字\"}\n```\n{\"x\": 1}"),
        Some(Point { x: 1 })
    );
    assert_eq!(
        prompts::parse_json::<Point>("{\"x\": 1} 后面还有 {\"x\": 2}"),
        Some(Point { x: 1 })
    );
    assert_eq!(prompts::parse_json::<Point>(""), None);
    assert_eq!(prompts::parse_json::<Point>("[1, 2]"), None);
}

fn step_doc(id: &str, project: &str, deps: &[&str]) -> String {
    let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
    format!(
        "{{\"id\": \"{id}\", \"title\": \"t{id}\", \"instruction\": \"做{id}\", \"project\": \"{project}\", \"depends_on\": [{}]}}",
        deps.join(",")
    )
}

fn ctx() -> prompts::PlanContext<'static> {
    prompts::PlanContext {
        projects: Box::leak(
            vec![
                KnownProject {
                    path: PROJECT_A.to_string(),
                    name: "alpha".to_string(),
                },
                KnownProject {
                    path: PROJECT_B.to_string(),
                    name: "beta".to_string(),
                },
            ]
            .into_boxed_slice(),
        ),
        known_agents: Box::leak(
            vec![EXECUTOR.to_string(), "other-agent".to_string()].into_boxed_slice(),
        ),
        projects_locked: false,
        // 沿用会话的校验用（v0.10.3 需求10）：默认没有存量步骤；要用的用例自己换（见 SessionPlan 用例）。
        task_id: "t",
        steps: Box::leak(Vec::new().into_boxed_slice()),
        default_executor: Some(EXECUTOR),
        // 模型候选（2026-12-24 批次02 反馈）：默认没有探针——只做成对那道；要查候选的用例自己换
        // （见 ctx_with_models）。
        model_options: None,
    }
}

/// 带模型候选的校验上下文（2026-12-24 批次02 反馈的用例用）：`catalog` 泄漏成 'static（与 ctx 同法）。
fn ctx_with_models(catalog: prompts::ModelCatalog) -> prompts::PlanContext<'static> {
    let base = ctx();
    prompts::PlanContext {
        model_options: Some(Box::leak(Box::new(catalog))),
        ..base
    }
}

/// 带存量步骤的校验上下文（沿用会话的用例用，v0.10.3 需求10）：`steps` 泄漏成 'static（与 ctx 同法）。
fn ctx_with_steps(steps: Vec<Step>) -> prompts::PlanContext<'static> {
    let base = ctx();
    prompts::PlanContext {
        steps: Box::leak(steps.into_boxed_slice()),
        task_id: base.task_id,
        projects: base.projects,
        known_agents: base.known_agents,
        projects_locked: base.projects_locked,
        default_executor: base.default_executor,
        model_options: base.model_options,
    }
}

#[test]
fn parse_plan_tolerates_fences_maps_and_string_dependencies() {
    let fenced = format!("```json\n{}\n```", plan_text(&[("s1", PROJECT_A, &[])]));
    let parsed = prompts::parse_plan(&fenced).unwrap();
    assert_eq!(parsed.steps.len(), 1);
    assert_eq!(parsed.steps[0].project, PROJECT_A);

    // steps 是以 id 为键的对象，depends_on 是一个字符串。
    let odd = r#"{"title": "T", "steps": {"s1": {"title": "a", "instruction": "x", "project": "D:/work/alpha", "depends_on": "s9"}}}"#;
    let parsed = prompts::parse_plan(odd).unwrap();
    assert_eq!(parsed.title.as_deref(), Some("T"));
    assert_eq!(parsed.steps[0].id, "s1");
    assert_eq!(parsed.steps[0].depends_on, vec!["s9".to_string()]);

    assert!(prompts::parse_plan("没有方案").is_none());
}

fn plan_text(steps: &[(&str, &str, &[&str])]) -> String {
    let items: Vec<String> = steps
        .iter()
        .map(|(id, project, deps)| step_doc(id, project, deps))
        .collect();
    format!("{{\"steps\": [{}]}}", items.join(","))
}

#[test]
fn validate_plan_accepts_a_sound_plan_and_normalizes() {
    let text = format!(
        "方案如下：\n{}\n以上。",
        plan_text(&[
            ("s1", "D:/work/alpha/", &[]),
            ("s2", PROJECT_B, &["s1", "s1", " s1 "]),
        ])
    );
    let mut parsed = prompts::parse_plan(&text).unwrap();
    parsed.steps[1].agent = Some("ghost-agent".into());
    let plan = prompts::validate_plan(&parsed, &ctx(), false).unwrap();
    assert_eq!(plan.len(), 2);
    assert_eq!(plan[0].project_path, PROJECT_A, "用清单里的规范路径");
    assert_eq!(plan[1].depends_on, vec!["s1".to_string()], "重复依赖去重");
    // 不在可用清单里的智能体回落为默认执行者。
    assert_eq!(plan[1].agent_id, None);

    parsed.steps[1].agent = Some(" other-agent ".into());
    let plan = prompts::validate_plan(&parsed, &ctx(), false).unwrap();
    assert_eq!(plan[1].agent_id.as_deref(), Some("other-agent"));
}

#[test]
fn validate_plan_rejects_bad_plans() {
    let good = plan_text(&[("s1", PROJECT_A, &[])]);
    let check = |text: &str| {
        let parsed = prompts::parse_plan(text).unwrap_or_default();
        prompts::validate_plan(&parsed, &ctx(), false).unwrap_err()
    };
    assert!(check("{}").contains("没有任何步骤"));
    assert!(check(&plan_text(&[("s1", "D:/elsewhere", &[])])).contains("不在可用项目清单里"));
    assert!(check(&plan_text(&[("s1", "", &[])])).contains("不在可用项目清单里"));
    // 限定了项目范围的任务：打回的话不能让分派者去「填一个真实存在的目录」——那条路在这个任务上走不通，
    // 会把它剩下的两次机会引到同一个死胡同（PR-G4）。
    let base = ctx();
    let locked = prompts::PlanContext {
        projects: base.projects,
        known_agents: base.known_agents,
        projects_locked: true,
        task_id: base.task_id,
        steps: base.steps,
        default_executor: base.default_executor,
        model_options: base.model_options,
    };
    let parsed = prompts::parse_plan(&plan_text(&[("s1", "D:/elsewhere", &[])])).unwrap();
    let reason = prompts::validate_plan(&parsed, &locked, false).unwrap_err();
    assert!(reason.contains("限定了项目范围"), "{reason}");
    assert!(!reason.contains("填一个真实存在的目录"), "{reason}");
    let reason = prompts::validate_plan(&parsed, &ctx(), false).unwrap_err();
    assert!(
        reason.contains("填一个真实存在的目录"),
        "没限定范围的任务照旧提示可以填目录：{reason}"
    );
    assert!(check(&plan_text(&[
        ("s1", PROJECT_A, &[]),
        ("s1", PROJECT_B, &[])
    ]))
    .contains("重复"));
    assert!(check(&plan_text(&[("s1", PROJECT_A, &["s9"])])).contains("不存在"));
    assert!(check(&plan_text(&[("s1", PROJECT_A, &["s1"])])).contains("依赖了它自己"));
    let cycle = check(&plan_text(&[
        ("s1", PROJECT_A, &["s3"]),
        ("s2", PROJECT_A, &["s1"]),
        ("s3", PROJECT_A, &["s2"]),
    ]));
    assert!(cycle.contains("循环"), "{cycle}");
    let _ = good;

    // 缺标题 / 缺指令。
    let no_title = r#"{"steps": [{"id": "s1", "instruction": "x", "project": "D:/work/alpha"}]}"#;
    assert!(check(no_title).contains("缺少标题"));
    let no_instruction = r#"{"steps": [{"id": "s1", "title": "t", "project": "D:/work/alpha"}]}"#;
    assert!(check(no_instruction).contains("缺少给执行者的指令"));
}

#[test]
fn validate_plan_assigns_ids_when_missing() {
    let text = r#"{"steps": [{"title": "a", "instruction": "x", "project": "D:/work/alpha"}, {"title": "b", "instruction": "y", "project": "D:/work/alpha", "depends_on": ["s1"]}]}"#;
    let parsed = prompts::parse_plan(text).unwrap();
    let plan = prompts::validate_plan(&parsed, &ctx(), false).unwrap();
    assert_eq!(plan[0].id, "s1");
    assert_eq!(plan[1].id, "s2");
    assert_eq!(plan[1].depends_on, vec!["s1".to_string()]);
}

#[test]
fn parse_verdict() {
    let done = prompts::parse_verdict(r#"{"verdict": "done", "note": " 接口写好了 "}"#).unwrap();
    assert_eq!(done.kind, prompts::VerdictKind::Done);
    assert_eq!(done.note, "接口写好了");
    let rework = prompts::parse_verdict(
        "```json\n{\"verdict\": \"rework\", \"rework_instruction\": \"补测试\"}\n```",
    )
    .unwrap();
    assert_eq!(rework.kind, prompts::VerdictKind::Rework);
    assert_eq!(rework.rework_instruction, "补测试");
    let blocked =
        prompts::parse_verdict(r#"{"verdict": "Blocked", "question": "用 JWT 还是 session？"}"#)
            .unwrap();
    assert_eq!(blocked.kind, prompts::VerdictKind::Blocked);
    assert_eq!(blocked.question, "用 JWT 还是 session？");
    // 一页纸批注第 4 条：「不复核」。
    let skip = prompts::parse_verdict(r#"{"verdict": "Skip", "note": "不必看"}"#).unwrap();
    assert_eq!(skip.kind, prompts::VerdictKind::Skip);
    assert_eq!(
        prompts::parse_verdict(r#"{"verdict": "no_review"}"#)
            .unwrap()
            .kind,
        prompts::VerdictKind::Skip
    );
    assert!(prompts::parse_verdict(r#"{"verdict": "maybe"}"#).is_none());
    assert!(prompts::parse_verdict("不是 json").is_none());
    // 需求3 第 3 件（乙方向）：复核结论可以带 release（要放出来的步骤序号 / id）；
    // 没带就是空。
    let with_release =
        prompts::parse_verdict(r#"{"verdict": "done", "note": "好了", "release": ["2", "s3"]}"#)
            .unwrap();
    assert_eq!(
        with_release.release,
        vec!["2".to_string(), "s3".to_string()]
    );
    assert!(prompts::parse_verdict(r#"{"verdict": "done"}"#)
        .unwrap()
        .release
        .is_empty());
}

/// 2026-12-26 收口LM 复核（需求3 批次07）：分派者照考卷例子写 `"release": [93]`（数组里放数字序号），
/// 旧口径 release 是普通 `Vec<String>`、serde 整份拒掉 → 暂缓中的收口步骤没被放出来。release 与
/// depends_on 同一个宽松口径（`string_or_vec`）：数组里的数字 / 字符串、单个值都认。
#[test]
fn verdict_release_accepts_numbers_strings_and_a_bare_value() {
    for text in [
        r#"{"verdict": "done", "note": "好了", "release": [93]}"#,
        r#"{"verdict": "done", "note": "好了", "release": ["93"]}"#,
        r#"{"verdict": "done", "note": "好了", "release": "93"}"#,
    ] {
        let verdict = prompts::parse_verdict(text).unwrap_or_else(|| panic!("认不出：{text}"));
        assert_eq!(verdict.kind, prompts::VerdictKind::Done, "{text}");
        assert_eq!(verdict.release, vec!["93".to_string()], "{text}");
    }
    // 混写也认：数字转字符串、空白去掉、空串不算。
    let mixed =
        prompts::parse_verdict(r#"{"verdict": "done", "release": [17, " s3 ", ""]}"#).unwrap();
    assert_eq!(mixed.release, vec!["17".to_string(), "s3".to_string()]);
    // 字符串字段不跟着放宽：note 给了数字照样不认（原因带字段名，见 verdict_parse_failures_name_the_field_and_reason）。
    assert!(prompts::parse_verdict(r#"{"verdict": "done", "note": 123}"#).is_none());
}

/// 需求3 批次07：结论解析不了时把「哪个字段、什么原因」带回去——serde 的原话、前面点字段；`release` 给了
/// 不认的形状报本文件的口径句；verdict 认不出点名四个值；没有 JSON 对象时直说。追问只有一次机会，
/// 错的字段一次说全。
#[test]
fn verdict_parse_failures_name_the_field_and_reason() {
    use prompts::parse_verdict_detailed as parse;
    // 字符串字段给了数字：serde 的原话。
    let err = parse(r#"{"verdict": "done", "note": 123}"#).unwrap_err();
    assert!(
        err.contains("note: invalid type: integer `123`, expected a string"),
        "{err}"
    );
    // release 给了不认的形状（布尔）：口径句。
    let err = parse(r#"{"verdict": "done", "release": true}"#).unwrap_err();
    assert!(err.contains("release: 应为字符串或数组"), "{err}");
    // 两个都错一次说全。
    let err = parse(r#"{"verdict": "done", "note": [], "release": {"a": 1}}"#).unwrap_err();
    assert!(err.contains("note: ") && err.contains("release: "), "{err}");
    // verdict 认不出：点名它写了什么、能写什么。
    let err = parse(r#"{"verdict": "maybe"}"#).unwrap_err();
    assert!(err.contains("verdict「maybe」"), "{err}");
    for allowed in ["skip", "done", "rework", "blocked"] {
        assert!(err.contains(allowed), "{err}");
    }
    // 没有 JSON 对象。
    let err = parse("我觉得挺好的").unwrap_err();
    assert!(err.contains("没有 JSON 对象"), "{err}");
    // 代码块、前后解释文字、前面一个坏对象：照旧认得出（与 parse_verdict 同一语义）。
    assert!(parse("```json\n{\"verdict\": \"done\", \"release\": [93]}\n```").is_ok());
    let ok = parse("说明 {不是 json} 之后 {\"verdict\": \"done\"}").unwrap();
    assert_eq!(ok.kind, prompts::VerdictKind::Done);
    // 与 parse_verdict 对得上：Err 的地方它回 None，Ok 的地方它回 Some。
    for text in [
        r#"{"verdict": "done", "note": 123}"#,
        r#"{"verdict": "maybe"}"#,
        "我觉得挺好的",
    ] {
        assert!(prompts::parse_verdict(text).is_none(), "{text}");
    }
}

/// 读源码守卫（需求3 批次07）：考卷里教的每一个 `{"verdict": …}` 例子都必须能被 `parse_verdict` 原样
/// 接受——2026-12-26 收口LM 复核时考卷教 `"release": [17]`（数字）、解析却只认字符串，分派者照抄就
/// 整份被拒。以后改例子或改解析口径，两边对不上这里就红。
#[test]
fn review_prompt_examples_are_accepted_by_the_parser() {
    let body = crate::agent::internal_prompts::PROMPT_TASK_REVIEW.body();
    let mut examples = 0usize;
    for (no, line) in body.lines().enumerate() {
        let Some(start) = line.find("{\"verdict\"") else {
            continue;
        };
        // 例子都是平对象（没有嵌套花括号）：到第一个 `}` 为止。
        let end = line[start..]
            .find('}')
            .map(|i| start + i + 1)
            .unwrap_or(line.len());
        let example = &line[start..end];
        examples += 1;
        let verdict = prompts::parse_verdict(example)
            .unwrap_or_else(|| panic!("考卷第 {} 行的例子解析不了：{example}", no + 1));
        let written = example
            .split("\"verdict\": \"")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .unwrap_or_else(|| panic!("例子没写 verdict：{example}"));
        let expected = match written {
            "skip" => prompts::VerdictKind::Skip,
            "done" => prompts::VerdictKind::Done,
            "rework" => prompts::VerdictKind::Rework,
            "blocked" => prompts::VerdictKind::Blocked,
            other => panic!("例子里的 verdict「{other}」不在四种之列：{example}"),
        };
        assert_eq!(verdict.kind, expected, "{example}");
        if example.contains("\"release\"") {
            assert_eq!(
                verdict.release,
                vec!["17".to_string()],
                "带 release 的例子应解析出 [\"17\"]：{example}"
            );
        } else {
            assert!(verdict.release.is_empty(), "{example}");
        }
    }
    assert!(
        examples >= 5,
        "考卷应至少教四种结论 + 一个带 release 的例子，实际 {examples} 个"
    );
}

/// 一页纸批注第 4 条（用户：「改成分派者智能体自行决定是否需要复核，给他足够的自由度，不用过多
/// 约束，不要强制让其复核或不复核」）：复核提示词把「复不复核」交给分派者、写明不复核怎么答，
/// 不再要求它一定复核。
#[test]
fn review_prompt_leaves_whether_to_review_to_the_dispatcher() {
    let step = sample_step();
    let task = sample_task(Tier::FullAuto);
    let review = prompts::review_prompt(&step, &task, "做完了", "");
    assert!(review.contains("要不要复核这一步，由你自己决定"));
    assert!(review.contains("{\"verdict\": \"skip\""));
    assert!(review.contains("不必每一步都检查"));
    assert!(!review.contains("判断它是否真的完成"), "不再要求它一定复核");
    assert!(
        !review.contains("【判定规则】"),
        "不再用判定规则规定它怎么复核"
    );
}

#[test]
fn parse_decision() {
    let d = prompts::parse_decision(r#"{"decision": "deny", "reply": " 风险太大 "}"#).unwrap();
    assert_eq!(d.decision.as_str(), "deny");
    assert_eq!(d.reply.as_deref(), Some("风险太大"));
    let d = prompts::parse_decision(r#"{"decision": "option:b", "reply": ""}"#).unwrap();
    assert_eq!(d.decision.option_id(), Some("b"));
    assert_eq!(d.reply, None);
    let d = prompts::parse_decision(r#"{"decision": "text: 先写测试再重构"}"#).unwrap();
    assert_eq!(d.decision.free_text(), Some("先写测试再重构"));
    assert!(prompts::parse_decision(r#"{"decision": "maybe"}"#).is_none());
    assert!(prompts::parse_decision(r#"{"reply": "x"}"#).is_none());
    assert!(prompts::parse_decision("").is_none());
}

#[test]
fn parse_relay_still_works() {
    // v0.10.3 需求2 后半：转述（parse_escalation）随「转你走主智能体出卡」的改法退役，
    // 用户答复的转达（parse_relay）保留。
    assert_eq!(
        prompts::parse_relay(r#"{"reply": " 用户同意，先备份再删 "}"#).unwrap(),
        "用户同意，先备份再删"
    );
    assert!(prompts::parse_relay(r#"{"reply": ""}"#).is_none());
    assert!(prompts::parse_relay("好的").is_none());
}

#[test]
fn parse_step_marker() {
    let done = prompts::parse_step_marker("我写好了接口。\nSTEP_RESULT: done\n").unwrap();
    assert!(done.done);
    assert_eq!(done.body, "我写好了接口。");

    let blocked =
        prompts::parse_step_marker("卡住了\n  step_result: blocked — 不知道用哪种认证  ").unwrap();
    assert!(!blocked.done);
    assert_eq!(blocked.reason, "不知道用哪种认证");
    assert_eq!(blocked.body, "卡住了");

    // 标记必须在最后一行。
    assert!(prompts::parse_step_marker("STEP_RESULT: done\n但后面又说了话").is_none());
    assert!(prompts::parse_step_marker("没有任何标记").is_none());
    assert!(prompts::parse_step_marker("STEP_RESULT: maybe").is_none());
    assert!(prompts::parse_step_marker("").is_none());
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
        goal: "给 alpha 补登录".into(),
        acceptance: Some("有测试".into()),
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

/// 三档审批共用的薄封装（填一份 ApprovalArgs）。
fn approval(
    kind: prompts::ApprovalKind,
    task: &Task,
    step: &Step,
    view: &prompts::RequestView<'_>,
    risk: &str,
    answer: &str,
) -> String {
    prompts::approval_prompt(
        kind,
        &prompts::ApprovalArgs {
            goal: &task.goal,
            step_title: &step.title,
            step_instruction: &step.instruction,
            view,
            risk,
            user_answer: answer,
            high_risk_category: "",
        },
    )
}

#[test]
fn executor_prompt_states_the_step_and_the_tier_rule() {
    let step = sample_step();
    for (tier, needle) in [
        (
            Tier::FullAuto,
            "本任务为全托管：需要确认的操作请直接按你的建议执行，不要停下来等待确认",
        ),
        (Tier::SmartReview, "会由任务分派者处理"),
        (Tier::ManualReview, "会由任务分派者转交用户处理"),
    ] {
        let prompt = prompts::executor_step_prompt(
            &step,
            &sample_task(tier),
            "",
            &[],
            prompts::StepReport::Text,
        );
        assert!(prompt.contains(needle), "{prompt}");
        assert!(prompt.contains("在 alpha 里实现 POST /login"));
        assert!(prompt.contains("STEP_RESULT: done"));
        assert!(prompt.contains("STEP_RESULT: blocked — <原因>"));
        assert!(prompt.contains("第 2 步：写登录接口"));
        assert!(prompt.contains("有测试"), "验收标准要带给执行者");
        assert!(!prompt.contains("【附注】"));
    }
    let with_note = prompts::executor_step_prompt(
        &step,
        &sample_task(Tier::FullAuto),
        " 自动重试 ",
        &[],
        prompts::StepReport::Text,
    );
    assert!(with_note.contains("【附注】\n自动重试"));
    // 全托管下不得出现「会由分派者处理」。
    let full = prompts::executor_step_prompt(
        &step,
        &sample_task(Tier::FullAuto),
        "",
        &[],
        prompts::StepReport::Text,
    );
    assert!(!full.contains("会由任务分派者处理"));
}

#[test]
fn dispatch_prompt_lists_only_in_scope_projects_and_the_contract() {
    let mut req = request(Tier::FullAuto);
    req.project_scope = vec![PROJECT_B.to_string()];
    let projects: Vec<KnownProject> =
        prompts::projects_in_scope(&req.known_projects, &req.project_scope)
            .into_iter()
            .cloned()
            .collect();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].name, "beta");
    let prompt = prompts::dispatcher_exam(
        prompts::ExamKind::Initial,
        &prompts::ExamArgs {
            task_id: "t",
            goal: &req.goal,
            acceptance: req.acceptance.as_deref(),
            instruction: "",
            current: &[],
            history: &[],
            projects: &projects,
            projects_locked: false,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents: &req.known_agents,
            corrective: Some("步骤「s2」的项目不在清单里"),
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    );
    assert!(prompt.contains(&format!("beta — {PROJECT_B}")));
    assert!(!prompt.contains(PROJECT_A), "范围外的项目不带给分派者");
    // v0.10.3 需求1：执行者由主智能体自己配，可写的 id 列给它。
    assert!(prompt.contains("other-agent"), "能写进 agent 的 id 列给它");
    assert!(prompt.contains("执行者由你自己配"));
    assert!(prompt.contains("只输出一个 JSON 对象"));
    assert!(prompt.contains("\"depends_on\""));
    assert!(
        prompt.contains("步骤「s2」的项目不在清单里"),
        "纠正说明要带上"
    );
    assert!(prompt.contains("登录接口有测试"), "验收标准要带");

    // 不限定范围 = 全部可用项目。
    let all = prompts::projects_in_scope(&req.known_projects, &[]);
    assert_eq!(all.len(), 2);
    assert!(prompts::projects_in_scope(&req.known_projects, &["/nowhere".into()]).is_empty());
}

#[test]
fn review_and_approval_prompts_carry_the_request() {
    let step = sample_step();
    let task = sample_task(Tier::ManualReview);
    let review = prompts::review_prompt(&step, &task, "我写好了，测试通过", "");
    assert!(review.contains("我写好了，测试通过"));
    assert!(review.contains("写登录接口"));
    assert!(review.contains("\"verdict\""));
    let empty = prompts::review_prompt(&step, &task, "   ", "");
    assert!(empty.contains("没有任何文字回复"));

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
    let view = prompts::RequestView {
        kind: REQUEST_KIND_INTERACTION,
        approval_kind: "",
        tool: None,
        summary: None,
        prompt: Some("用哪个方案？"),
        options: &options,
        allow_multiple: false,
        allow_custom_text: true,
        payload: &serde_json::json!({"prompt": "用哪个方案？"}),
    };
    let decide = approval(
        prompts::ApprovalKind::Decide,
        &task,
        &step,
        &view,
        "普通操作",
        "",
    );
    assert!(decide.contains("用哪个方案？"));
    assert!(decide.contains("a — 方案甲：稳妥"));
    assert!(decide.contains("b — 方案乙"));
    assert!(decide.contains("\"decision\""));
    let escalate = approval(prompts::ApprovalKind::Escalate, &task, &step, &view, "", "");
    // v0.10.3 需求2 后半：不再转述（summary/suggestion 退役）——出提问卡带建议，回决定。
    assert!(escalate.contains("提问工具"));
    assert!(escalate.contains("\"decision\""));
    let relay = approval(
        prompts::ApprovalKind::Relay,
        &task,
        &step,
        &view,
        "",
        "选方案乙",
    );
    assert!(relay.contains("选方案乙"));
    assert!(relay.contains("\"reply\""));
    // 单选不提多选；多选题在选项表头提示模型（裁决只能选一个 id）。
    assert!(!decide.contains("可多选"), "单选题的提示词不提多选");
    let multi = prompts::RequestView {
        allow_multiple: true,
        ..view
    };
    let multi_decide = approval(
        prompts::ApprovalKind::Decide,
        &task,
        &step,
        &multi,
        "普通操作",
        "",
    );
    assert!(multi_decide.contains("可选选项（可多选；id — 标签：说明）："));
    assert!(multi_decide.contains("a — 方案甲：稳妥"));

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
    let decide = approval(
        prompts::ApprovalKind::Decide,
        &task,
        &step,
        &approval_view,
        "普通操作",
        "",
    );
    assert!(decide.contains("工具：bash"));
    assert!(decide.contains("审批类型：command"));
    // R5：裁决提示词里写明规则认定的风险。
    assert!(decide.contains("这项请求按规则属于：普通操作"));
    let risky = approval(
        prompts::ApprovalKind::Decide,
        &task,
        &step,
        &approval_view,
        "高风险（推送或改写版本记录）",
        "",
    );
    assert!(risky.contains("这项请求按规则属于：高风险（推送或改写版本记录）"));
    assert!(decide.contains("cargo test"));
    assert!(decide.contains("只能 approve 或 deny"));
    // 很大的参数会被截断。
    let big = serde_json::json!({"blob": "x".repeat(10_000)});
    let big_view = prompts::RequestView {
        payload: &big,
        ..approval_view
    };
    let decide = approval(
        prompts::ApprovalKind::Decide,
        &task,
        &step,
        &big_view,
        "普通操作",
        "",
    );
    assert!(decide.contains('…'));
    assert!(decide.len() < 6_000);
}

#[test]
fn rework_and_follow_up_prompts_keep_the_completion_convention() {
    let step = sample_step();
    let rework = prompts::executor_turn_prompt(
        prompts::TurnKind::Rework,
        &step,
        "缺测试",
        "",
        0,
        "补上登录接口的测试",
        prompts::StepReport::Text,
    );
    assert!(rework.contains("补上登录接口的测试"));
    assert!(rework.contains("缺测试"));
    assert!(rework.contains("STEP_RESULT"));
    let follow = prompts::executor_turn_prompt(
        prompts::TurnKind::FollowUp { who: "用户" },
        &step,
        "",
        " 先别动数据库 ",
        0,
        "",
        prompts::StepReport::Text,
    );
    assert!(follow.contains("先别动数据库"));
    assert!(follow.contains("STEP_RESULT"));
}

// ── 步骤结果上报的措辞（2026-12-10 反馈第 5 条，用户裁决：只有内置 jishu agent 用内部工具上报，其它
// 智能体照旧明文；判定按智能体写死，不做「这家装没装工具」的探测）。执行者走哪一种由接入层告诉引擎
// （`StepReport`：能力位 + 随包扩展开没开），提示词不认识任何一家智能体 ──

#[test]
fn the_tool_variant_reports_by_tool_and_the_text_variant_keeps_the_marker() {
    let step = sample_step();
    let task = sample_task(Tier::FullAuto);
    // 带工具：收尾是调 jishu_step_result 工具上报，不再要求 STEP_RESULT 行；
    // 工具没调成时要兜底（重试一次，再不行改写明文行），不能把步骤挂死。
    let tool = prompts::executor_step_prompt(&step, &task, "", &[], prompts::StepReport::Tool);
    assert!(tool.contains("jishu_step_result"));
    // 2026-12-14 公司体验反馈第 3 条：收尾只讲两条路——默认调工具；工具报错重试一次，仍不成就写 STEP_RESULT 行。
    // 不写「不要在回复里写 STEP_RESULT 行」这类本来没提的事，也不写「老办法」这种开发过程的说法。
    assert!(tool.contains("工具报错时重试一次"), "{tool}");
    assert!(
        !tool.contains("老办法") && !tool.contains("不要在回复里写"),
        "{tool}"
    );
    assert!(tool.contains("重试一次"));
    assert!(tool.contains("STEP_RESULT: done"), "兜底写法还留着");
    assert!(!tool.contains("回复的最后一行必须是下面两行之一"));
    // 不带工具（其它智能体；用户关了那个扩展时也是这一种）：照旧明文，不提工具。
    let text = prompts::executor_step_prompt(&step, &task, "", &[], prompts::StepReport::Text);
    assert!(!text.contains("jishu_step_result"));
    assert!(text.contains("回复的最后一行必须是下面两行之一"));
    assert!(text.contains("STEP_RESULT: done"));
    assert!(text.contains("STEP_RESULT: blocked — <原因>"));
}

#[test]
fn follow_up_family_reminder_follows_the_report_variant() {
    let step = sample_step();
    let rework = prompts::executor_turn_prompt(
        prompts::TurnKind::Rework,
        &step,
        "",
        "",
        0,
        "补上测试",
        prompts::StepReport::Tool,
    );
    assert!(rework.contains("jishu_step_result 工具上报结果"));
    assert!(!rework.contains("以 STEP_RESULT 行结束回复"));
    let resume = prompts::executor_turn_prompt(
        prompts::TurnKind::Resume,
        &step,
        "",
        "",
        90,
        "换一种做法",
        prompts::StepReport::Tool,
    );
    assert!(resume.contains("jishu_step_result 工具上报结果"));
    let follow = prompts::executor_turn_prompt(
        prompts::TurnKind::FollowUp { who: "用户" },
        &step,
        "",
        "先别动数据库",
        0,
        "",
        prompts::StepReport::Tool,
    );
    assert!(follow.contains("jishu_step_result 工具上报结果"));
    // 明文那一种的三条照旧。
    for prompt in [
        prompts::executor_turn_prompt(
            prompts::TurnKind::Rework,
            &step,
            "",
            "",
            0,
            "补上测试",
            prompts::StepReport::Text,
        ),
        prompts::executor_turn_prompt(
            prompts::TurnKind::Resume,
            &step,
            "",
            "",
            90,
            "换一种做法",
            prompts::StepReport::Text,
        ),
        prompts::executor_turn_prompt(
            prompts::TurnKind::FollowUp { who: "用户" },
            &step,
            "",
            "先别动数据库",
            0,
            "",
            prompts::StepReport::Text,
        ),
    ] {
        assert!(prompt.contains("以 STEP_RESULT 行结束回复"), "{prompt}");
        assert!(!prompt.contains("jishu_step_result"));
    }
}

#[test]
fn review_prompt_wording_accepts_both_result_forms() {
    let step = sample_step();
    let task = sample_task(Tier::SmartReview);
    let review = prompts::review_prompt(&step, &task, "做完了", "");
    // 分派者可能是任何一家：skip 与 blocked 的措辞两种上报方式都认。
    assert!(review.contains("结果工具上报了 done / blocked"));
    assert!(review.contains("STEP_RESULT: done / STEP_RESULT: blocked"));
    assert!(review.contains("结果工具或 STEP_RESULT: blocked 标记"));
}

#[test]
fn replan_prompt_shows_the_current_plan() {
    let task = sample_task(Tier::FullAuto);
    let mut done = sample_step();
    done.status = StepStatus::Completed;
    done.result_summary = Some("接口写好了".into());
    let mut queued = Step::new(
        "t-s3".into(),
        "t",
        3,
        "写测试".into(),
        "补测试".into(),
        PROJECT_B.into(),
        vec![],
        None,
        1,
    );
    queued.status = StepStatus::Queued;
    let projects = vec![KnownProject {
        path: PROJECT_A.into(),
        name: "alpha".into(),
    }];
    let agents = [EXECUTOR.to_string()];
    let prompt = prompts::dispatcher_exam(
        prompts::ExamKind::Replan,
        &prompts::ExamArgs {
            task_id: "t",
            goal: &task.goal,
            acceptance: task.acceptance.as_deref(),
            instruction: "测试不用写了",
            current: &[done, queued],
            history: &[],
            projects: &projects,
            projects_locked: false,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents: &agents,
            corrective: None,
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    );
    assert!(prompt.contains("测试不用写了"));
    assert!(prompt.contains("已完成"));
    assert!(prompt.contains("接口写好了"));
    assert!(prompt.contains("排队中"));
    assert!(prompt.contains("\"steps\""));
    // 【当前方案】每步列方案 id（短 id，2026-12-26 批次06）：分派者照抄回去就对得上号；不再给完整行 id。
    assert!(prompt.contains("第 2 步 s1「写登录接口」"), "{}", prompt);
    assert!(prompt.contains("第 3 步 s3「写测试」"));
    assert!(!prompt.contains("t-s1「"), "完整行 id 不再出现");
    // 规则对齐：默认不打断、restart、保留的步骤 id 写方案 id、不再教「或完整 id」。
    assert!(prompt.contains("默认不打断"));
    assert!(prompt.contains("\"restart\": true"));
    assert!(prompt.contains("保留的步骤 id 写它在【当前方案】里的方案 id"));
    assert!(!prompt.contains("或完整 id"));
    assert!(prompt.contains("\"restart\": false"), "样例带 restart");
}

#[test]
fn project_label_prefers_the_known_name() {
    let known = vec![KnownProject {
        path: PROJECT_A.into(),
        name: "alpha".into(),
    }];
    assert_eq!(prompts::project_label("D:/work/alpha", &known), "alpha");
    assert_eq!(
        prompts::project_label("D:/Work/Alpha", &known),
        if cfg!(windows) { "alpha" } else { "Alpha" }
    );
    assert_eq!(prompts::project_label("/srv/other/app/", &[]), "app");
    assert_eq!(prompts::project_label("C:\\work\\beta", &[]), "beta");
    assert_eq!(prompts::project_label("", &[]), "");
}

/// 没限定范围时考卷里列哪些项目（v0.10.2 需求15，02 第 7 节）：这个任务**已经用到的**优先，
/// 加上清单里排前面的最多 [`prompts::EXAM_PROJECTS_CAP`] 个（清单建任务那一刻就按最近活跃排，
/// 排前面 = 最近用过的）；其余不列，个数回给末尾那句「另有 M 个…」。
#[test]
fn unlocked_exams_list_used_projects_plus_the_thirty_most_recent() {
    let known: Vec<KnownProject> = (0..40)
        .map(|n| KnownProject {
            path: format!("D:/work/p{n:02}"),
            name: format!("p{n:02}"),
        })
        .collect();
    // 任务已经用到的是排第 35 的那个：不在前 30 里也得列出来。
    let used = vec!["D:/work/p35".to_string()];
    let (listed, omitted) = prompts::capped_projects(&known, &used, prompts::EXAM_PROJECTS_CAP);
    assert_eq!(listed.len(), 31, "用到的 1 个 + 最近的 30 个");
    assert_eq!(listed[0].name, "p35", "任务用到的排最前");
    assert_eq!(omitted, 9, "40 - 31 = 9 个没列");
    let names: Vec<&str> = listed.iter().map(|p| p.name.as_str()).collect();
    assert!(
        names.contains(&"p00") && names.contains(&"p29"),
        "最近的前 30 个"
    );
    assert!(!names.contains(&"p34") && !names.contains(&"p36"));
    // 用到的路径写法不一样（大小写 / 反斜杠）也算同一个。
    let used = vec![r"d:\WORK\P35".to_string()];
    let (listed, _) = prompts::capped_projects(&known, &used, prompts::EXAM_PROJECTS_CAP);
    assert!(listed.iter().any(|p| p.name == "p35"), "路径按规范化比");
    // 不超过上限：全列，没有「另有」。
    let (listed, omitted) = prompts::capped_projects(&known[..5], &[], prompts::EXAM_PROJECTS_CAP);
    assert_eq!(listed.len(), 5);
    assert_eq!(omitted, 0);
    // 上限是 30。
    assert_eq!(prompts::EXAM_PROJECTS_CAP, 30);
}

/// 【可用项目】末尾的「另有 M 个项目没有列出」：只在没限定范围且真有没列的才说；
/// 限定了范围的任务清单是封闭的，照旧全列、不说这句。
#[test]
fn the_projects_seg_names_the_omitted_count_only_when_capped() {
    let known = vec![KnownProject {
        path: PROJECT_A.into(),
        name: "alpha".into(),
    }];
    let plain = prompts::projects_seg(&known, 0, false);
    assert!(!plain.contains("没有列出"), "{plain}");
    let capped = prompts::projects_seg(&known, 7, false);
    assert!(
        capped.contains("另有 7 个项目没有列出") && capped.contains("完整路径"),
        "{capped}"
    );
    let locked = prompts::projects_seg(&known, 7, true);
    assert!(!locked.contains("没有列出"), "{locked}");
}

// ── 沿用会话（v0.10.3 需求10）：`session` 字段的解析与落地校验（确认43 / 45）──────────

/// 一份带 `session` 字段的方案文本（别的字段照 `step_doc` 的形状给全）。
fn session_doc(id: &str, project: &str, session: &str, deps: &[&str]) -> String {
    let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
    format!(
        r#"{{"id": "{id}", "title": "t{id}", "instruction": "做{id}", "project": "{project}", "depends_on": [{deps}], "session": {session}}}"#,
        deps = deps.join(",")
    )
}

/// 被沿用的那一步（第 3 步，已完成，带真实会话号，默认执行者，项目 alpha）。
fn ran_step() -> Step {
    let mut step =
        crate::command_center::tests::support::sample_step("t-s3", "t", StepStatus::Completed);
    step.position = 3;
    step.title = "装依赖".into();
    step.project_path = PROJECT_A.into();
    step.session_id = Some("native-done-1".into());
    step
}

fn check_with(steps: Vec<Step>, text: &str) -> Result<Vec<prompts::PlannedStep>, String> {
    let context = ctx_with_steps(steps);
    // 用例给的是步骤数组，包成方案对象再解析。
    let wrapped = format!(
        "{{\"steps\": [{}]}}",
        text.trim_start_matches('[').trim_end_matches(']')
    );
    let parsed = prompts::parse_plan(&wrapped).unwrap_or_default();
    prompts::validate_plan(&parsed, &context, false)
}

/// 写序号 = 沿用第 N 步；写 "new" / 不写 = 新会话（解析结果落在 `PlannedStep.session` 上）。
#[test]
fn session_field_resolves_to_the_ran_step_or_a_fresh_session() {
    // 数字与数字串都收（模型偶尔把序号写成数字）。
    for raw in ["3", "\"3\""] {
        let text = format!("[{}]", session_doc("s1", PROJECT_A, raw, &[]));
        let plan = check_with(vec![ran_step()], &text).unwrap();
        assert_eq!(
            plan[0].session,
            SessionPlan::Inherit("t-s3".into()),
            "raw={raw}"
        );
    }
    // "new" 与不写。
    let plan = check_with(
        vec![ran_step()],
        &format!("[{}]", session_doc("s1", PROJECT_A, "\"new\"", &[])),
    )
    .unwrap();
    assert_eq!(plan[0].session, SessionPlan::New);
    let text = format!("[{}]", step_doc("s1", PROJECT_A, &[]));
    let plan = check_with(vec![ran_step()], &text).unwrap();
    assert_eq!(plan[0].session, SessionPlan::NotWritten);
    // 沿用链：s2 沿用 s1、s1 沿用第 3 步——两边都解析到最终源头行。
    let text = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "3", &[]),
        session_doc("s2", PROJECT_A, "\"s1\"", &["s1"])
    );
    let plan = check_with(vec![ran_step()], &text).unwrap();
    assert_eq!(plan[0].session, SessionPlan::Inherit("t-s3".into()));
    assert_eq!(plan[1].session, SessionPlan::Inherit("t-s3".into()));
}

/// 条件不满足整份退回，原因点名是哪一步、差在哪（确认45）。
#[test]
fn session_inheritance_is_rejected_with_a_named_reason() {
    let check = |steps: Vec<Step>, text: &str| check_with(steps, text).unwrap_err();
    // 任务里没有第 9 步。
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "9", &[]));
    assert!(check(vec![ran_step()], &text).contains("没有第 9 步"));
    // 写法认不出。
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "\"tomorrow\"", &[]));
    assert!(check(vec![ran_step()], &text).contains("认不出"));
    // 本方案里的新步骤没有会话。
    let text = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "\"new\"", &[]),
        session_doc("s2", PROJECT_A, "\"s1\"", &["s1"])
    );
    assert!(check(vec![], &text).contains("还没有自己的会话"));
    // 被沿用那一步还没有会话（没开跑过：排队中）。
    let mut queued = ran_step();
    queued.status = StepStatus::Queued;
    queued.session_id = None;
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "3", &[]));
    assert!(check(vec![queued], &text).contains("还没有会话"));
    // 临时号也不算（那是新会话还没拿到真实号时的键）。
    let mut transient = ran_step();
    transient.session_id = Some("pending-abc".into());
    assert!(check(vec![transient], &text).contains("还没有会话"));
    // 换了项目。
    let text = format!("[{}]", session_doc("s1", PROJECT_B, "3", &[]));
    let reason = check(vec![ran_step()], &text);
    assert!(reason.contains("不是同一个项目"), "{reason:?}");
    // 换了执行者。
    let text = format!(
        r#"[{{"id": "s1", "title": "t1", "instruction": "做", "project": "{PROJECT_A}", "depends_on": [], "agent": "other-agent", "session": 3}}]"#
    );
    let reason = check(vec![ran_step()], &text);
    assert!(reason.contains("不是同一个执行者"), "{reason:?}");
    // 被沿用那一步还在跑（这一例不换执行者，才轮到状态这条拦）。
    let mut running = ran_step();
    running.status = StepStatus::Running;
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "3", &[]));
    let reason = check(vec![running], &text);
    assert!(reason.contains("还在跑"), "{reason:?}");
    // 已打断 / 失败 / 受阻 / 已跳过都行（能沿用）；排队中、已暂缓、已取消不行。
    for (status, word) in [
        (StepStatus::Interrupted, None),
        (StepStatus::Failed, None),
        (StepStatus::Blocked, None),
        (StepStatus::Skipped, None),
        (StepStatus::Paused, Some("已暂缓")),
        (StepStatus::Cancelled, Some("已取消")),
    ] {
        let mut source = ran_step();
        source.status = status;
        let result = check_with(vec![source], &text);
        match word {
            Some(word) => assert!(result.unwrap_err().contains(word), "{status:?}"),
            None => assert!(result.is_ok(), "{status:?}: {result:?}"),
        }
    }
}

/// session 引用认完整 id 与批内方案 id（v0.10.3 需求3 批次05：模型照「当前方案」抄完整 id
/// 是最常见的写法，别让写法本身把可沿用的行当成「新步骤」挡在门外）；保留的步骤按完整 id
/// 写进方案时，链条也走得到任务里那一行。
#[test]
fn session_refs_accept_full_ids_and_plan_ids_of_task_steps() {
    // 完整 id。
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "\"t-s3\"", &[]));
    let plan = check_with(vec![ran_step()], &text).unwrap();
    assert_eq!(plan[0].session, SessionPlan::Inherit("t-s3".into()));
    // 批内方案 id（第 3 步在第 1 批，批内方案 id 就是 s3）。
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "\"s3\"", &[]));
    let plan = check_with(vec![ran_step()], &text).unwrap();
    assert_eq!(plan[0].session, SessionPlan::Inherit("t-s3".into()));
    // 保留的步骤按完整 id 写进方案（带全字段），另一条沿用它：链条走到任务里那行。
    let kept = format!(
        "[{},{}]",
        format!(
            r#"{{"id": "t-s3", "title": "装依赖", "instruction": "装", "project": "{PROJECT_A}"}}"#
        ),
        session_doc("s1", PROJECT_A, "\"t-s3\"", &[])
    );
    let plan = check_with(vec![ran_step()], &kept).unwrap();
    assert_eq!(plan[1].session, SessionPlan::Inherit("t-s3".into()));
}

/// 退回原因带「建议改成什么」（批次05）：没会话的叫它 depends_on + 开新会话；认不出的四种
/// 写法各给例；项目不符的建议换源头或开新会话。
#[test]
fn rejected_session_reasons_carry_a_suggestion() {
    // 被沿用的行还没开跑（排队中，没有会话号）。
    let mut queued = ran_step();
    queued.status = StepStatus::Queued;
    queued.session_id = None;
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "3", &[]));
    let reason = check_with(vec![queued], &text).unwrap_err();
    assert!(reason.contains("还没有会话"), "{reason:?}");
    assert!(
        reason.contains("depends_on") && reason.contains("新会话"),
        "给改法：{reason:?}"
    );
    // 写法认不出：四种写法各给例。
    let text = format!("[{}]", session_doc("s1", PROJECT_A, "\"明天再说\"", &[]));
    let reason = check_with(vec![ran_step()], &text).unwrap_err();
    assert!(reason.contains("认不出"), "{reason:?}");
    assert!(
        reason.contains("显示序号") && reason.contains("完整 id"),
        "给写法：{reason:?}"
    );
    // 不是同一个项目：建议换源头或开新会话。
    let text = format!("[{}]", session_doc("s1", PROJECT_B, "3", &[]));
    let reason = check_with(vec![ran_step()], &text).unwrap_err();
    assert!(reason.contains("不是同一个项目"), "{reason:?}");
    assert!(reason.contains("新会话"), "给改法：{reason:?}");
}

/// 同一批里两步沿用同一个会话、又没有先后依赖：整份退回，原因写清是哪两步（验收 4）。
#[test]
fn two_steps_on_the_same_session_without_a_dependency_are_rejected() {
    // 逐条校验过了，再过「同会话须有先后依赖」的那道（整份校验在 `admit_and_validate_plan` 里串着跑）。
    let both = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "3", &[]),
        session_doc("s2", PROJECT_A, "3", &[])
    );
    let steps = vec![ran_step()];
    let plan = check_with(steps.clone(), &both).unwrap();
    let reason = crate::command_center::plan_build::check_session_dependencies("t", &plan, &steps)
        .unwrap_err();
    assert!(
        reason.contains("s1") && reason.contains("s2") && reason.contains("没有先后依赖"),
        "{reason}"
    );
    // 加上依赖就过。
    let chained = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "3", &[]),
        session_doc("s2", PROJECT_A, "3", &["s1"])
    );
    let plan = check_with(steps.clone(), &chained).unwrap();
    assert!(
        crate::command_center::plan_build::check_session_dependencies("t", &plan, &steps).is_ok()
    );
    // 各自新会话（不写 / 写 new）不受限制。
    let fresh = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "\"new\"", &[]),
        session_doc("s2", PROJECT_A, "\"new\"", &[])
    );
    let plan = check_with(steps.clone(), &fresh).unwrap();
    assert!(
        crate::command_center::plan_build::check_session_dependencies("t", &plan, &steps).is_ok()
    );
    // 调整方案时保留的步骤（简写只写 id，行上有会话）与新写的沿用撞上同样要依赖。
    let mut kept = ran_step();
    kept.id = "t-s1".into();
    kept.position = 1;
    let text = format!(
        "[{},{}]",
        step_doc("s1", PROJECT_A, &[]),
        session_doc("s2", PROJECT_A, "1", &[])
    );
    let with = vec![kept];
    let parsed = check_with(with.clone(), &text).unwrap();
    let reason = crate::command_center::plan_build::check_session_dependencies("t", &parsed, &with)
        .unwrap_err();
    assert!(reason.contains("没有先后依赖"), "{reason}");
}

/// 沿用链里的环整份退回；沿用链的条件对最终源头查（中间跳项目不同不拦，终点不同才拦）。
#[test]
fn session_chains_check_cycles_and_the_ultimate_source() {
    // 环：s1 沿用 s2、s2 又沿用 s1。
    let cycle = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "\"s2\"", &[]),
        session_doc("s2", PROJECT_A, "\"s1\"", &[])
    );
    let reason = check_with(vec![ran_step()], &cycle).unwrap_err();
    assert!(reason.contains("循环"), "{reason}");
    // 链的条件对终点查：s2 沿用 s1（项目 alpha，沿用第 3 步），s2 自己项目 beta —— 对第 3 步（alpha）不同项目，退回。
    let cross = format!(
        "[{},{}]",
        session_doc("s1", PROJECT_A, "3", &[]),
        session_doc("s2", PROJECT_B, "\"s1\"", &["s1"])
    );
    let reason = check_with(vec![ran_step()], &cross).unwrap_err();
    assert!(reason.contains("不是同一个项目"), "{reason}");
}

/// 需求3 第 2 件（验收 3 / 4）：校验方案时 depends_on 除本方案的 id 外，也认任务里已有
/// 步骤的写法——显示序号、方案 id、完整 id、id 尾巴（撞名加过 ~n 的也认），都落到那一步的
/// 方案 id 上（落地时引擎按它换算回真实步骤号）。
#[test]
fn validate_plan_resolves_dependencies_written_against_existing_steps() {
    let with = |id: &str, position: u32, batch_no: u32, status: StepStatus| -> Step {
        let mut step = Step::new(
            id.into(),
            "t",
            position,
            format!("步骤{id}"),
            "做".into(),
            PROJECT_A.into(),
            vec![],
            None,
            1,
        );
        step.batch_no = batch_no;
        step.status = status;
        step
    };
    let existing = vec![
        with("t-s5", 5, 1, StepStatus::Completed),
        with("t-b2-s6", 6, 2, StepStatus::Queued),
        with("t-s7~1", 7, 1, StepStatus::Queued),
    ];
    let ctx = ctx_with_steps(existing);
    let text = format!(
        "方案如下：\n{}\n以上。",
        plan_text(&[
            ("s1", PROJECT_A, &["5"]),
            ("s2", PROJECT_A, &["s6"]),
            ("s3", PROJECT_A, &["s7", "t-b2-s6"]),
        ])
    );
    let parsed = prompts::parse_plan(&text).unwrap();
    let plan = prompts::validate_plan(&parsed, &ctx, false).unwrap();
    // 2026-12-26 批次06：最新批次（第 2 批）的行写方案 id、前面批次（第 1 批）的行写完整行 id——
    // 方案 id 跨批次会撞名，以前一律写方案 id，换算落空变空串。
    assert_eq!(
        plan[0].depends_on,
        vec!["t-s5".to_string()],
        "序号 → 那一行（前面批次：完整 id）"
    );
    assert_eq!(
        plan[1].depends_on,
        vec!["s6".to_string()],
        "最新批次的方案 id 照旧"
    );
    assert_eq!(
        plan[2].depends_on,
        vec!["t-s7~1".to_string(), "s6".to_string()],
        "id 尾巴（带 ~n 的剥掉再认）落到那一行的完整 id；最新批次的完整 id 落到方案 id"
    );
    // 认不出的写法照旧退回。
    let bad = format!(
        "方案如下：\n{}\n以上。",
        plan_text(&[("s1", PROJECT_A, &["99"])])
    );
    let reason =
        prompts::validate_plan(&prompts::parse_plan(&bad).unwrap(), &ctx, false).unwrap_err();
    assert!(reason.contains("不存在"), "{reason}");
}

// ── 2026-12-24 批次02 反馈：方案步骤的 model / provider 要么生效要么报错，不再静默丢 ──

/// 执行者 → 那家的模型候选（模型用例用；键 = 实效执行者）。
fn catalog_with(entries: Vec<(&str, prompts::ModelOptions)>) -> prompts::ModelCatalog {
    entries
        .into_iter()
        .map(|(executor, options)| (executor.to_string(), options))
        .collect()
}

/// 一个带额外字段的步骤 JSON（模型用例用）。
fn step_doc_with(extra: &str) -> String {
    format!(
        r#"{{"steps": [{{"id": "s1", "title": "t", "instruction": "做", "project": "{PROJECT_A}"{extra}}}]}}"#
    )
}

/// 只写一半（只有 model、或只有 provider）整份退回，报错指明哪一步、哪个字段、给了什么值；
/// 以前没有成对校验——字段被静默丢掉，方案照落（验收 4）。
#[test]
fn plan_step_models_must_come_in_pairs() {
    let only_model = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(r#", "provider": "", "model": "glm-5.4""#)).unwrap(),
        &ctx(),
        false,
    )
    .unwrap_err();
    assert!(only_model.contains("成对写"), "{only_model}");
    assert!(only_model.contains("s1"), "{only_model}");
    assert!(only_model.contains("glm-5.4"), "{only_model}");
    let only_provider = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(r#", "provider": "zhipu""#)).unwrap(),
        &ctx(),
        false,
    )
    .unwrap_err();
    assert!(only_provider.contains("成对写"), "{only_provider}");
    assert!(only_provider.contains("zhipu"), "{only_provider}");
}

/// 写全了且模型在那家执行者的候选里：落成 PlannedStep 的模型，没写的步骤照旧默认（验收 1 / 3）。
#[test]
fn plan_step_models_in_candidates_land_and_defaults_stay_default() {
    let catalog = catalog_with(vec![(
        EXECUTOR,
        prompts::ModelOptions::Options(vec![("zhipu".into(), "glm-5.4".into())]),
    )]);
    let parsed = prompts::parse_plan(&format!(
        r#"{{"steps": [{{"id": "s1", "title": "t", "instruction": "做", "project": "{PROJECT_A}", "provider": "zhipu", "model": "glm-5.4"}}, {{"id": "s2", "title": "t2", "instruction": "做", "project": "{PROJECT_A}"}}]}}"#
    ))
    .unwrap();
    let plan = prompts::validate_plan(&parsed, &ctx_with_models(catalog), false).unwrap();
    let model = plan[0].model_ref().expect("模型落成 PlannedStep");
    assert_eq!(
        (model.provider.as_str(), model.model.as_str()),
        ("zhipu", "glm-5.4")
    );
    assert!(plan[1].model_ref().is_none(), "没写的照旧默认");
    // 执行者按任务默认（步骤没写 agent）：候选键就是默认执行者。
    assert_eq!(plan[0].agent_id, None);
}

/// 模型不在那家执行者的候选里：整份退回，报错带步骤、字段与原值，不静默回落默认（验收 4·核心）。
#[test]
fn a_model_outside_the_executors_candidates_rejects_the_whole_plan() {
    let catalog = catalog_with(vec![(
        EXECUTOR,
        prompts::ModelOptions::Options(vec![("zhipu".into(), "glm-5.3-flash".into())]),
    )]);
    let reason = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(
            r#", "provider": "zhipu", "model": "glm-5.4""#,
        ))
        .unwrap(),
        &ctx_with_models(catalog),
        false,
    )
    .unwrap_err();
    assert!(reason.contains("s1"), "{reason}");
    assert!(reason.contains("zhipu/glm-5.4"), "{reason}");
    assert!(reason.contains("候选"), "{reason}");
    // 没有候选清单（引擎没被告知探针）时只做成对那道：写了就收，落地后由运行时报错兜底。
    let trusted = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(
            r#", "provider": "zhipu", "model": "glm-5.4""#,
        ))
        .unwrap(),
        &ctx(),
        false,
    );
    assert!(trusted.is_ok(), "{:?}", trusted.err());
}

/// 执行者不是内置智能体（选不了模型）：退回，原因带上那家的拒绝理由与写的值（验收 4）。
#[test]
fn a_model_on_a_non_builtin_executor_is_refused() {
    let reason_text = "「other-agent」不是内置智能体，步骤选不了模型（选了也不生效）";
    let catalog = catalog_with(vec![(
        "other-agent",
        prompts::ModelOptions::Refused(reason_text.to_string()),
    )]);
    let reason = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(
            r#", "agent": "other-agent", "provider": "zhipu", "model": "glm-5.4""#,
        ))
        .unwrap(),
        &ctx_with_models(catalog),
        false,
    )
    .unwrap_err();
    assert!(reason.contains("s1"), "{reason}");
    assert!(reason.contains("不是内置智能体"), "{reason}");
    assert!(reason.contains("zhipu/glm-5.4"), "{reason}");
}

/// 类型怪异的值（数字）：解析这层收成串、校验按「不在候选里」退回且带上原值（验收 4；
/// 和 session 的「解析这层不报错、校验统一退回」同一口径）。
#[test]
fn a_number_typed_model_is_rejected_with_the_value_shown() {
    let catalog = catalog_with(vec![(
        EXECUTOR,
        prompts::ModelOptions::Options(vec![("zhipu".into(), "glm-5.4".into())]),
    )]);
    let reason = prompts::validate_plan(
        &prompts::parse_plan(&step_doc_with(r#", "model": 5.3"#)).unwrap(),
        &ctx_with_models(catalog),
        false,
    )
    .unwrap_err();
    assert!(reason.contains("5.3"), "{reason}");
}

/// model / provider 与 agent / role / agent_source 同一批落地互不干扰（验收 6）。
#[test]
fn models_land_alongside_agent_role_and_source() {
    let catalog = catalog_with(vec![(
        EXECUTOR,
        prompts::ModelOptions::Options(vec![("zhipu".into(), "glm-5.4".into())]),
    )]);
    let parsed = prompts::parse_plan(&step_doc_with(
        r#", "agent": "executor-agent", "role": "代码审核", "agent_source": "named", "provider": "zhipu", "model": "glm-5.4""#,
    ))
    .unwrap();
    let plan = prompts::validate_plan(&parsed, &ctx_with_models(catalog), false).unwrap();
    let model = plan[0].model_ref().expect("模型带上");
    assert_eq!(model.model, "glm-5.4");
    assert_eq!(plan[0].agent_id.as_deref(), Some(EXECUTOR));
    assert_eq!(plan[0].role.as_deref(), Some("代码审核"));
    assert_eq!(
        plan[0].source,
        crate::command_center::agent_dataset::DispatchSource::Named
    );
}

// ── 2026-12-26 批次06 反馈：调整方案落地认完整 id、在跑默认续跑、影响面确认 ──

/// 步骤行（批次06 的用例用）：`t-` 前缀的 id、给定序号 / 批次 / 状态。
fn row(id: &str, position: u32, batch_no: u32, status: StepStatus) -> Step {
    let mut step = Step::new(
        id.into(),
        "t",
        position,
        format!("步骤{id}"),
        "做".into(),
        PROJECT_A.into(),
        vec![],
        None,
        1,
    );
    step.batch_no = batch_no;
    step.status = status;
    step
}

/// (a) 校验层规范化（验收 1）：分派者照旧考卷抄了完整行 id（`t-s5`）或带批次前缀的方案 id（`b2-s6`），
/// `validate_plan` 把它改写成那一行的方案 id——后面落地对号、依赖换算都在同一个空间里算。
/// 依赖里写完整 id 的也同样落到方案 id / 完整 id（按批次）。
#[test]
fn validate_plan_normalizes_step_ids_written_as_full_row_ids() {
    let existing = vec![
        row("t-s5", 5, 1, StepStatus::Running),
        row("t-b2-s6", 6, 2, StepStatus::Queued),
    ];
    let ctx = ctx_with_steps(existing);
    let text = format!(
        "{{\"steps\": [{{\"id\": \"t-s5\", \"title\": \"t5\", \"instruction\": \"做5\", \"project\": \"{PROJECT_A}\", \"depends_on\": []}}, \
          {{\"id\": \"b2-s6\", \"title\": \"t6\", \"instruction\": \"做6\", \"project\": \"{PROJECT_A}\", \"depends_on\": [\"t-s5\"]}}]}}"
    );
    let parsed = prompts::parse_plan(&text).unwrap();
    let plan = prompts::validate_plan(&parsed, &ctx, false).unwrap();
    assert_eq!(plan[0].id, "s5", "完整行 id → 方案 id");
    assert_eq!(plan[1].id, "s6", "带批次前缀的方案 id → 方案 id");
    // 依赖里的完整 id：t-s5 在第 1 批（前面批次）→ 完整 id；t-b2-s6 这种最新批次的会落到方案 id。
    assert_eq!(
        plan[1].depends_on,
        vec!["t-s5".to_string()],
        "前面批次的依赖写完整 id"
    );
    let text2 = format!(
        "{{\"steps\": [{{\"id\": \"s7\", \"title\": \"t7\", \"instruction\": \"做7\", \"project\": \"{PROJECT_A}\", \"depends_on\": [\"t-b2-s6\", \"b2-s6\"]}}]}}"
    );
    let plan2 = prompts::validate_plan(&prompts::parse_plan(&text2).unwrap(), &ctx, false).unwrap();
    assert_eq!(
        plan2[0].depends_on,
        vec!["s6".to_string()],
        "最新批次的完整 id / 带前缀写法都落到方案 id（去重）"
    );
    assert_eq!(plan[1].restart, false, "没写 restart = 不打断");
    // 两条 id 规范化后指向同一行：整份退回。
    let dup = format!(
        "{{\"steps\": [{{\"id\": \"s5\", \"title\": \"a\", \"instruction\": \"做\", \"project\": \"{PROJECT_A}\"}}, \
          {{\"id\": \"t-s5\", \"title\": \"b\", \"instruction\": \"做\", \"project\": \"{PROJECT_A}\"}}]}}"
    );
    let reason =
        prompts::validate_plan(&prompts::parse_plan(&dup).unwrap(), &ctx, false).unwrap_err();
    assert!(
        reason.contains("步骤 id「s5」与「t-s5」都指向同一步"),
        "{reason}"
    );
    // 新步骤的 id 碰巧等于某行的方案 id：原有口径（会被当成那一步），规范化不动它；也不报错。
    let fresh = plan_text(&[("s5", PROJECT_A, &[])]);
    assert!(prompts::validate_plan(&prompts::parse_plan(&fresh).unwrap(), &ctx, false).is_ok());
}

/// (b) `restart` 宽松布尔（同 `redo`）：字符串 / 数字也认；写了 true 才停下来重来。
#[test]
fn plan_step_restart_is_a_lenient_bool() {
    let text = format!(
        "{{\"steps\": [{{\"id\": \"s1\", \"title\": \"t\", \"instruction\": \"做\", \"project\": \"{PROJECT_A}\", \"restart\": \"true\"}}, \
          {{\"id\": \"s2\", \"title\": \"t\", \"instruction\": \"做\", \"project\": \"{PROJECT_A}\", \"restart\": 1, \"depends_on\": [\"s1\"]}}, \
          {{\"id\": \"s3\", \"title\": \"t\", \"instruction\": \"做\", \"project\": \"{PROJECT_A}\", \"restart\": \"no\", \"depends_on\": [\"s2\"]}}]}}"
    );
    let plan = prompts::validate_plan(&prompts::parse_plan(&text).unwrap(), &ctx(), false).unwrap();
    assert_eq!(
        (plan[0].restart, plan[1].restart, plan[2].restart),
        (true, true, false)
    );
}

/// (c) 影响面确认的答复与考卷：`{"decision": "land"}` / `"drop"`（大小写、同义词也认），认不出 None；
/// 考卷带四个计数、要停掉的名单与两种答法，没有要停掉的就不带那一段。
#[test]
fn replan_confirm_reply_and_exam() {
    let parse = crate::command_center::reply_parse::parse_replan_confirm;
    assert_eq!(parse("{\"decision\": \"land\"}"), Some(true));
    assert_eq!(parse("```json\n{\"decision\": \"DROP\"}\n```"), Some(false));
    assert_eq!(parse("{\"decision\": \"confirm\"}"), Some(true));
    assert_eq!(parse("{\"decision\": \"放弃\"}"), Some(false));
    assert_eq!(parse("{\"decision\": \"maybe\"}"), None);
    assert_eq!(parse("好的"), None);
    let exam = prompts::replan_confirm_prompt(
        " 把测试去掉 ",
        "将停掉 1 个在跑的步骤（第 2 步「写测试」）、新建 1 个、跳过 1 个、原地改 0 个",
        &["第 2 步「写测试」".to_string()],
    );
    assert!(exam.contains("把测试去掉"));
    assert!(exam.contains("将停掉 1 个在跑的步骤"));
    assert!(exam.contains("【将停掉的在跑步骤】\n第 2 步「写测试」"));
    assert!(exam.contains("\"decision\": \"land\"") && exam.contains("\"decision\": \"drop\""));
    assert!(!exam.contains("{{"), "占位符都填掉：{exam}");
    let calm = prompts::replan_confirm_prompt(
        "x",
        "不停掉任何在跑的步骤、新建 1 个、跳过 0 个、原地改 0 个",
        &[],
    );
    assert!(!calm.contains("【将停掉的在跑步骤】"));
}
