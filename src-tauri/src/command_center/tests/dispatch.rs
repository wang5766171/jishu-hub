//! 场景：新建任务 → 分派者出方案 → 步骤入库 → 巡检发租约。

use super::support::*;
use crate::command_center::model::*;

fn login_plan() -> String {
    plan(&[
        ("s1", "写登录接口", PROJECT_A, &[]),
        ("s2", "写测试", PROJECT_A, &["s1"]),
        ("s3", "更新文档", PROJECT_B, &[]),
    ])
}

#[tokio::test]
async fn new_task_is_dispatching_and_briefs_the_dispatcher() {
    let h = Harness::new();
    let task = h.create(Tier::SmartReview).await;
    assert_eq!(task.status, TaskStatus::Dispatching);
    assert_eq!(task.title, "给 alpha 项目补上登录功能");
    assert_eq!(task.tier, Tier::SmartReview);
    assert_eq!(task.executor_agent_id.as_deref(), Some(EXECUTOR));
    assert!(h.has_event("任务已创建，正在请分派者拆分步骤（审批档：智能审核）"));

    // 分派者的第一轮：新会话、在分派者的工作目录里、用指定的模型。
    let key = h.dispatcher_key(1).await;
    assert!(key.starts_with("pending-"), "分派者第一轮是新会话：{key}");
    let send = h.launcher.sends()[0].clone();
    assert_eq!(send.agent_id, DISPATCHER);
    assert_eq!(send.project_path, DISPATCHER_CWD);
    assert!(send.session_id.is_none());
    assert_eq!(
        send.pending_key.as_deref(),
        Some(key.as_str()),
        "新会话的临时键由引擎预分配，接入层原样用它"
    );
    assert_eq!(send.provider.as_deref(), Some("provider-x"));
    assert_eq!(send.model.as_deref(), Some("model-x"));
    assert!(send.message.contains("给 alpha 项目补上登录功能"));
    assert!(send.message.contains("登录接口有测试"));

    let detail = h.svc.get_task(&task.id).unwrap();
    assert_eq!(detail.task.status, TaskStatus::Dispatching);
    assert!(detail.steps.is_empty());
    assert_eq!(h.svc.list_tasks().unwrap()[0].1.total_steps, 0);
}

#[tokio::test]
async fn plan_lands_as_queued_steps_and_leases_are_taken_exactly_once() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let steps = h.dispatch_plan(&task.id, &login_plan()).await;
    assert_eq!(steps.len(), 3);
    assert!(steps.iter().all(|s| s.status == StepStatus::Queued));
    assert_eq!(
        positions(&steps),
        vec![(1, "写登录接口"), (2, "写测试"), (3, "更新文档")]
    );
    let s1 = h.step(&task.id, "写登录接口");
    let s2 = h.step(&task.id, "写测试");
    let s3 = h.step(&task.id, "更新文档");
    assert_eq!(s2.depends_on, vec![s1.id.clone()]);
    assert_eq!(s1.project_path, PROJECT_A);
    assert_eq!(s3.project_path, PROJECT_B);
    assert_eq!(s1.instruction, "执行：写登录接口");
    assert_ne!(s1.id, s3.id);
    assert!(s1.session_id.is_none() && s1.lease_token.is_none());

    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Active, "刚入方案、等着调度");
    assert_eq!(landed.title, "登录功能", "标题取方案里的标题");
    assert_eq!(
        landed.plan_summary.as_deref(),
        Some("1. 写登录接口；2. 写测试；3. 更新文档")
    );
    assert!(h.has_event("分派者已给出方案（共 3 步）：1. 写登录接口；2. 写测试；3. 更新文档"));

    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(transcript.len(), 1);
    assert_eq!(transcript[0].kind, "dispatch");
    assert!(transcript[0].ok);
    assert!(transcript[0]
        .output
        .as_deref()
        .is_some_and(|o| o.contains("写登录接口")));

    // 第一次巡检：s1、s3 领到租约开始执行；s2 等依赖。
    h.tick().await;
    let (s1, s2, s3) = (
        h.step(&task.id, "写登录接口"),
        h.step(&task.id, "写测试"),
        h.step(&task.id, "更新文档"),
    );
    assert_eq!(s1.status, StepStatus::Running);
    assert_eq!(s3.status, StepStatus::Running);
    assert_eq!(s2.status, StepStatus::Queued);
    for running in [&s1, &s3] {
        assert_eq!(running.attempt, 1);
        assert!(running.lease_token.is_some(), "领到租约");
        assert_eq!(running.lease_at, Some(h.clock.now()));
        assert_eq!(running.started_at, Some(h.clock.now()));
        assert!(
            running.session_id.is_none(),
            "执行者会话还没解析出真实会话号"
        );
    }
    assert_ne!(s1.lease_token, s3.lease_token);
    assert!(h.has_event("步骤 1「写登录接口」开始执行（项目：alpha）"));
    assert!(h.has_event("步骤 3「更新文档」开始执行（项目：beta）"));

    // 执行者收到的步骤指令。
    let executor = h.executor_sends();
    assert_eq!(executor.len(), 2);
    assert!(executor
        .iter()
        .all(|r| r.agent_id == EXECUTOR && r.session_id.is_none()));
    let projects: Vec<&str> = {
        let mut v: Vec<&str> = executor.iter().map(|r| r.project_path.as_str()).collect();
        v.sort();
        v
    };
    assert_eq!(projects, vec![PROJECT_A, PROJECT_B]);
    let prompt = h.executor_message("第 1 步：写登录接口");
    assert!(prompt.contains("【本步骤指令】\n执行：写登录接口"));
    assert!(prompt.contains("STEP_RESULT: done"));
    assert!(prompt.contains("本任务为全托管"));

    // 第二次巡检：不重复拉起。
    h.tick().await;
    h.tick().await;
    assert_eq!(h.launcher.sends().len(), 3, "1 次分派者 + 2 次执行者");

    let counters = h.svc.list_tasks().unwrap().remove(0).1;
    assert_eq!(
        counters,
        TaskSummaryCounters {
            total_steps: 3,
            completed_steps: 0,
            running_steps: 2,
            attention_steps: 0,
        }
    );
}

fn positions(steps: &[Step]) -> Vec<(u32, &str)> {
    steps
        .iter()
        .map(|s| (s.position, s.title.as_str()))
        .collect()
}

#[tokio::test]
async fn dependency_chain_unlocks_after_review() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &login_plan()).await;
    h.tick().await;
    let s1 = h.step(&task.id, "写登录接口");
    let key = h.step_key(&s1).await;

    // 执行者说做完了 → 交给分派者复核。
    h.push(
        &key,
        vec![
            text_event("接口写好了\nSTEP_RESULT: done"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let review = h.dispatcher_key(2).await;
    assert_eq!(
        review,
        h.launcher.key_of_send(1).unwrap(),
        "分派者沿用同一个会话"
    );
    let review_prompt = h.dispatcher_prompts()[1].clone();
    assert!(review_prompt.contains("写登录接口"));
    assert!(
        review_prompt.contains("接口写好了"),
        "复核提示词带着执行者的话"
    );
    h.dispatcher_reply(2, r#"{"verdict": "done", "note": "接口完成"}"#)
        .await;

    let done = h.step(&task.id, "写登录接口");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.result_summary.as_deref(), Some("接口完成"));
    assert!(done.finished_at.is_some() && done.lease_token.is_none());
    assert!(h.has_event("步骤 1「写登录接口」已完成：接口完成"));
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Queued,
        "下一次巡检才领取"
    );

    h.tick().await;
    let s2 = h.step(&task.id, "写测试");
    assert_eq!(s2.status, StepStatus::Running);
    assert_eq!(s2.attempt, 1);
    assert!(h
        .executor_message("第 2 步：写测试")
        .contains("执行：写测试"));
    // 分派者对话：拆步一轮 + 复核一轮。
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(
        kinds(&transcript),
        vec!["dispatch", "review"],
        "执行者的步骤回合不经过分派者"
    );
    assert_eq!(transcript[1].step_id.as_deref(), Some(done.id.as_str()));
}

fn kinds(turns: &[DispatcherTurn]) -> Vec<&str> {
    turns.iter().map(|t| t.kind.as_str()).collect()
}

#[tokio::test]
async fn parallel_limit_caps_running_steps_per_task() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_parallel_steps: 1,
            ..confirm_off()
        })
        .unwrap();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写登录接口", PROJECT_A, &[]),
            ("s2", "更新文档", PROJECT_B, &[]),
        ]),
    )
    .await;
    h.tick().await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "写登录接口").status, StepStatus::Running);
    assert_eq!(h.step(&task.id, "更新文档").status, StepStatus::Ready);
    assert_eq!(h.executor_sends().len(), 1);

    // s1 完成并通过复核后，s2 才拿到名额。
    let s1 = h.step(&task.id, "写登录接口");
    let key = h.step_key(&s1).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    assert_eq!(h.step(&task.id, "更新文档").status, StepStatus::Ready);
    h.tick().await;
    assert_eq!(h.step(&task.id, "更新文档").status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 2);
}

#[tokio::test]
async fn invalid_plan_is_corrected_twice_then_the_task_needs_attention() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let bad = plan(&[("s1", "写接口", "D:/elsewhere", &[])]);
    let reason = "步骤「s1」的项目「D:/elsewhere」不在可用项目清单里";

    h.dispatcher_reply(1, &bad).await;
    assert!(h.has_event(&format!("第 1 次没有拿到可执行的方案：{reason}，正在重试")));
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching, "还在重试");

    h.dispatcher_reply(2, &bad).await;
    assert!(
        h.dispatcher_prompts()[1].contains(&format!("上一次的输出有问题：{reason}")),
        "重出时带着纠正说明"
    );
    assert!(h.has_event("第 2 次没有拿到可执行的方案"));

    h.dispatcher_reply(3, &bad).await;
    let after = h.task(&task.id);
    assert_eq!(after.status, TaskStatus::Attention);
    assert!(h.steps(&task.id).is_empty(), "没有留下任何步骤");
    assert!(h.has_event("连续 3 次都没有拿到可执行的方案"));
    assert!(h.has_event("或换一个分派模型"));
    assert_eq!(h.dispatcher_calls(), 3);
    assert_eq!(h.svc.attention_count().unwrap(), 1);
    assert_eq!(
        h.svc.list_tasks().unwrap()[0].1,
        TaskSummaryCounters::default()
    );

    // 之后巡检不再去找分派者。
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), 3);
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(transcript.len(), 3);
    assert!(transcript.iter().all(|t| t.kind == "dispatch" && t.ok));
}

#[tokio::test]
async fn cycle_in_dependencies_is_rejected_until_fixed() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(
        1,
        &plan(&[
            ("s1", "a", PROJECT_A, &["s2"]),
            ("s2", "b", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    assert!(h.has_event("形成了循环"));
    h.dispatcher_reply(
        2,
        &plan(&[("s1", "a", PROJECT_A, &[]), ("s2", "b", PROJECT_A, &["s1"])]),
    )
    .await;
    assert_eq!(h.steps(&task.id).len(), 2);
    assert!(h.dispatcher_prompts()[1].contains("形成了循环"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn unknown_agent_falls_back_to_the_default_executor() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let json = format!(
        r#"{{"steps": [
            {{"id": "s1", "title": "a", "instruction": "做 a", "project": "{PROJECT_A}", "depends_on": [], "agent": "ghost-agent"}},
            {{"id": "s2", "title": "b", "instruction": "做 b", "project": "{PROJECT_A}", "depends_on": ["s1"], "agent": "other-agent"}}
        ]}}"#
    );
    h.dispatch_plan(&task.id, &json).await;
    assert_eq!(
        h.step(&task.id, "a").agent_id,
        None,
        "不认识的智能体回落为默认"
    );
    assert_eq!(
        h.step(&task.id, "b").agent_id.as_deref(),
        Some("other-agent")
    );
    h.tick().await;
    assert_eq!(h.executor_sends()[0].agent_id, EXECUTOR);
}

#[tokio::test]
async fn project_scope_restricts_the_brief_to_the_dispatcher() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.project_scope = vec![PROJECT_B.to_string()];
    let task = h.create_with(req).await;
    h.dispatcher_key(1).await;
    let prompt = h.launcher.sends()[0].message.clone();
    assert!(prompt.contains(&format!("beta — {PROJECT_B}")));
    assert!(!prompt.contains(PROJECT_A), "范围外的项目不带给分派者");

    // 范围外的方案照样被拒。
    let bad = plan(&[("s1", "a", PROJECT_A, &[])]);
    h.dispatcher_reply(1, &bad).await;
    assert!(h.has_event("不在可用项目清单里"));
    h.dispatcher_reply(2, &plan(&[("s1", "a", PROJECT_B, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1);
}

#[tokio::test]
async fn dispatcher_launch_failure_is_retried() {
    let h = Harness::new();
    h.launcher.fail_send(1, "进程启动失败");
    let task = h.create(Tier::FullAuto).await;
    h.wait_event("第 1 次没有拿到可执行的方案：无法联系分派者：进程启动失败，正在重试")
        .await;
    // 没发起成功的那一轮不留空壳：预登记的临时键撤掉，重试换一个新的键。
    let failed_key = h.launcher.sends()[0]
        .pending_key
        .clone()
        .expect("新会话由引擎预分配临时键");
    assert!(failed_key.starts_with("pending-"));
    assert!(
        !h.svc.is_tracked(&failed_key),
        "没发起成功的预登记要撤掉，否则下一次会把它当成已有会话"
    );
    h.dispatcher_reply(2, &plan(&[("s1", "a", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1);
    assert_ne!(
        h.launcher.sends()[1].pending_key.as_deref(),
        Some(failed_key.as_str()),
        "重试用新的临时键"
    );
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(transcript.len(), 2);
    assert!(!transcript[0].ok);
    assert!(transcript[1].ok);
    assert!(transcript[0].output.is_none());
}

#[tokio::test]
async fn dispatcher_turn_ending_badly_counts_as_a_failed_attempt() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_end(1, "", TurnEnd::Error).await;
    assert!(h.has_event("分派者这一轮没有正常结束（出错）"));
    h.dispatcher_reply(2, &plan(&[("s1", "a", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1);
}

#[tokio::test]
async fn dispatcher_timeout_gives_up_without_retrying() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 差一秒到期限：还在等。
    h.clock.advance_secs(599);
    yield_a_few().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    assert_eq!(h.dispatcher_calls(), 1);

    h.clock.advance_secs(1);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "超时不再重试：那一轮还在跑");
    assert!(h.has_event("等待分派者回应超时，任务需要处理"));
    assert!(h.steps(&task.id).is_empty());

    // 迟到的回复不再被采纳。
    h.push(
        &key,
        vec![
            text_event(&plan(&[("s1", "a", PROJECT_A, &[])])),
            complete_event(),
        ],
    );
    h.tick().await;
    assert!(h.steps(&task.id).is_empty());
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(transcript.len(), 1);
    assert!(!transcript[0].ok);
}

async fn yield_a_few() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}
