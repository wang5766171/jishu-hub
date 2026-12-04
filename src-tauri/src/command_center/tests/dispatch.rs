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
    let reason = "步骤「s1」的项目「D:/elsewhere」不在可用项目清单里，也不是本机存在的目录：请从清单里选，或填一个真实存在的目录的完整路径";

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

// ── v0.10.0 装包后第七轮反馈第 3 条：没登记过的目录自动登记成项目（tests/06 §二十七 PR-G1 ~ PR-G3；
//    评审修复轮补 PR-G5 ~ PR-G7）──
//
// 用户裁决原话：「3、自动登记」。公司实测：为了在一个新目录里做项目，只能在每一步指令里写绝对路径。
//
// 分两步：校验方案之前只在内存清单上认这个目录（方案没被采用就不动登记簿）；方案过了校验、就要落地时
// 才真正登记，登记不成这一版方案不落地。

/// 一个本机真实存在、但没登记成项目的目录；返回它写成正斜杠的路径（分派者常这么写）。
fn fresh_dir(name: &str) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(name);
    std::fs::create_dir_all(&path).unwrap();
    let raw = path.to_string_lossy().replace('\\', "/");
    (dir, raw)
}

/// 把项目登记簿（manual_projects.json）和隐藏清单换到临时目录里：这几个用例会往里登记，不能写进开发机
/// 真实的 `~/.jishu-hub`。调用方持有共享的测试锁（同一进程里改这个目录的测试串行）。
fn isolated_registry() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
    let guard = crate::agent::manifest::env_test_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    crate::hub::set_state_dir_for_test(Some(dir.path().to_path_buf()));
    (dir, guard)
}

/// 登记簿里有没有这个目录。
fn registry_has(raw: &str) -> bool {
    crate::hub::load_manual_projects()
        .unwrap()
        .iter()
        .any(|p| normalize_path(p) == normalize_path(raw))
}

#[tokio::test]
async fn a_real_directory_that_is_not_a_project_yet_is_registered_and_the_plan_passes() {
    let (_state, _guard) = isolated_registry();
    let (_keep, raw) = fresh_dir("new-ai");
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    // 提示词里说明了可以写清单外的目录。
    h.await_dispatcher(1).await;
    assert!(h.dispatcher_prompts()[0].contains("本机真实存在的目录会自动登记成项目"));
    h.dispatcher_reply(1, &plan(&[("s1", "在新目录里搭骨架", &raw, &[])]))
        .await;
    until(|| h.steps(&task.id).len() == 1).await;
    let steps = h.steps(&task.id);
    assert_eq!(steps.len(), 1, "方案通过，不用在指令里写绝对路径");
    assert!(h.has_event("方案用到的目录已登记成项目：new-ai"));
    // 步骤的项目是登记下来的规范路径（反斜杠、真实大小写），不是分派者写的写法。
    assert_ne!(steps[0].project_path, raw);
    assert_eq!(normalize_path(&steps[0].project_path), normalize_path(&raw));
    // 真的进了项目登记簿——项目列表从它读。只断言时间线那一句和任务自己的清单，登记这一步被拿掉也照样绿。
    assert!(registry_has(&raw), "登记簿里有这个目录");
    // 记进了任务的可用项目清单：之后的重新分派、安排下一批也认得它。
    let context = h.store.load_task_context(&task.id).unwrap();
    assert!(
        context
            .known_projects
            .iter()
            .any(|p| normalize_path(&p.path) == normalize_path(&raw)),
        "任务的可用项目清单里有它"
    );
    // 登记不碰隐藏清单。
    assert!(!crate::hub::load_hidden_set()
        .contains(&crate::project::encode_project_path(&steps[0].project_path)));
    crate::hub::set_state_dir_for_test(None);
}

#[tokio::test]
async fn a_directory_that_does_not_exist_is_still_rejected_and_nothing_is_registered() {
    let (_state, _guard) = isolated_registry();
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let bad = plan(&[("s1", "写接口", "Z:/no/such/dir-9f3a", &[])]);
    h.dispatcher_reply(1, &bad).await;
    assert!(h.has_event("不在可用项目清单里，也不是本机存在的目录"));
    assert!(!h.has_event("已登记成项目"), "目录不存在：不登记");
    let context = h.store.load_task_context(&task.id).unwrap();
    assert!(
        context
            .known_projects
            .iter()
            .all(|p| !p.path.contains("dir-9f3a")),
        "清单没变"
    );
    assert!(
        crate::hub::load_manual_projects().unwrap().is_empty(),
        "登记簿没动"
    );
    h.dispatcher_reply(2, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1, "换成清单里的项目就通过");
    crate::hub::set_state_dir_for_test(None);
}

#[tokio::test]
async fn a_task_with_a_project_scope_does_not_register_directories_outside_it() {
    let (_state, _guard) = isolated_registry();
    let (_keep, raw) = fresh_dir("outside-scope");
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.project_scope = vec![PROJECT_A.to_string()];
    h.create_with(req).await;
    // 限定了范围：提示词说只能从清单里选，不说可以写别的目录。
    h.await_dispatcher(1).await;
    let prompt = h.dispatcher_prompts()[0].clone();
    assert!(prompt.contains("这个任务限定了项目范围"));
    assert!(!prompt.contains("会自动登记成项目"));
    let bad = plan(&[("s1", "写接口", &raw, &[])]);
    h.dispatcher_reply(1, &bad).await;
    assert!(h.has_event("不在可用项目清单里"), "范围外的目录照旧打回");
    assert!(
        h.has_event("限定了项目范围"),
        "打回的话要点明这个任务限定了项目范围，不让它去填别的目录"
    );
    assert!(!h.has_event("已登记成项目"), "限定了范围就不登记");
    assert!(!registry_has(&raw), "登记簿没动");
    crate::hub::set_state_dir_for_test(None);
}

/// 方案用到了一个真实的新目录，却因为别的原因没过校验：方案没被采用，登记簿不能动。
#[tokio::test]
async fn a_plan_that_fails_validation_for_another_reason_registers_nothing() {
    let (_state, _guard) = isolated_registry();
    let (_keep, raw) = fresh_dir("not-yet");
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, &plan(&[("s1", "写接口", &raw, &["s9"])]))
        .await;
    assert!(
        h.has_event("依赖的步骤「s9」不存在"),
        "目录是真的，方案却因为依赖不存在被打回"
    );
    assert!(!h.has_event("已登记成项目"));
    assert!(!registry_has(&raw), "方案没被采用：登记簿不动");
    let context = h.store.load_task_context(&task.id).unwrap();
    assert!(
        context
            .known_projects
            .iter()
            .all(|p| normalize_path(&p.path) != normalize_path(&raw)),
        "任务的清单也没动"
    );
    // 分派者换成清单里的项目重出：通过，这时也没有登记任何东西。
    h.dispatcher_reply(2, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    until(|| h.steps(&task.id).len() == 1).await;
    assert!(!h.has_event("已登记成项目"));
    assert!(!registry_has(&raw));
    crate::hub::set_state_dir_for_test(None);
}

/// 登记簿写不进去：这一版方案不落地，时间线不写「已登记」，任务转「需要处理」。
#[tokio::test]
async fn when_the_registry_cannot_be_written_the_plan_does_not_land_and_nothing_claims_it_did() {
    let (state, _guard) = isolated_registry();
    let (_keep, raw) = fresh_dir("unwritable");
    // 占住登记簿的位置：读写都会失败。
    std::fs::create_dir_all(state.path().join("manual_projects.json")).unwrap();
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, &plan(&[("s1", "写接口", &raw, &[])]))
        .await;
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    assert!(h.steps(&task.id).is_empty(), "登记不成：方案不落地");
    assert!(h.has_event("方案用到的目录没能登记成项目"));
    assert!(h.has_event("没能写项目登记簿"), "原因要写出来");
    assert!(!h.has_event("已登记成项目"));
    let context = h.store.load_task_context(&task.id).unwrap();
    assert!(
        context
            .known_projects
            .iter()
            .all(|p| normalize_path(&p.path) != normalize_path(&raw)),
        "任务的清单没动"
    );
    crate::hub::set_state_dir_for_test(None);
}

/// 用户隐藏过的项目：分派者写了它，任务照常用，但不替用户取消隐藏，时间线写明。
#[tokio::test]
async fn a_hidden_project_stays_hidden_when_a_plan_uses_it() {
    let (_state, _guard) = isolated_registry();
    let (_keep, raw) = fresh_dir("hidden-one");
    let canonical = crate::command_center::existing_dir(&raw).unwrap().path;
    crate::hub::add_manual_project(&canonical).unwrap();
    let encoded = crate::project::encode_project_path(&canonical);
    crate::hub::hide_project(&encoded).unwrap();
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, &plan(&[("s1", "写接口", &raw, &[])]))
        .await;
    until(|| h.steps(&task.id).len() == 1).await;
    assert_eq!(h.steps(&task.id).len(), 1, "隐藏着的项目任务照常能用");
    assert!(
        crate::hub::is_project_hidden(&encoded).unwrap(),
        "不替用户取消隐藏"
    );
    assert!(h.has_event("方案用到的目录是隐藏着的项目：hidden-one"));
    assert!(!h.has_event("已登记成项目"), "它早就在登记簿里：不报新登记");
    crate::hub::set_state_dir_for_test(None);
}

#[test]
fn registering_a_directory_needs_an_absolute_path_to_an_existing_directory() {
    let (state, _guard) = isolated_registry();
    let (keep, raw) = fresh_dir("reg-check");
    let registered =
        crate::command_center::register_existing_dir(&raw).expect("真实存在的目录登记得了");
    let registered = registered.expect("目录是真的");
    assert_eq!(registered.entry.name, "reg-check");
    assert_eq!(normalize_path(&registered.entry.path), normalize_path(&raw));
    assert!(!registered.hidden);
    assert!(registry_has(&raw), "真的写进了登记簿");
    // 同一个目录再登记一次还是它（幂等）。
    assert!(crate::command_center::register_existing_dir(&raw)
        .unwrap()
        .is_some());
    // 相对路径：哪怕当前目录下有这个目录也不登记。
    assert!(crate::command_center::register_existing_dir("src")
        .unwrap()
        .is_none());
    // 不存在 / 是文件不是目录。
    assert!(
        crate::command_center::register_existing_dir("Z:/no/such/dir-c27e")
            .unwrap()
            .is_none()
    );
    let file = keep.path().join("a-file.txt");
    std::fs::write(&file, "x").unwrap();
    assert!(
        crate::command_center::register_existing_dir(&file.to_string_lossy())
            .unwrap()
            .is_none()
    );
    // 登记簿的位置被一个目录占住（读写都会失败）：报错，不当作登记成功。
    let registry = state.path().join("manual_projects.json");
    std::fs::remove_file(&registry).unwrap();
    std::fs::create_dir_all(&registry).unwrap();
    let error = crate::command_center::register_existing_dir(&raw).unwrap_err();
    assert!(error.contains("reg-check"), "错误里带目录名：{error}");
    assert!(error.contains("登记簿"), "{error}");
    crate::hub::set_state_dir_for_test(None);
}

/// 任务层不认识界面框架：`command_center/` 的非测试源码里不出现 `tauri::`（阻塞 IO 用 tokio 的阻塞线程池，
/// DEVELOP_READ §10「任务层核心不得依赖界面框架类型」）。
#[test]
fn the_task_layer_never_names_the_ui_framework() {
    fn offenders_in(path: &std::path::Path, out: &mut Vec<String>) {
        let text = std::fs::read_to_string(path).unwrap();
        let mut in_test_module = false;
        for (n, line) in text.lines().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("#[cfg(test)]") {
                in_test_module = true;
            }
            if in_test_module && trimmed.starts_with("mod ") {
                break;
            }
            if !in_test_module && line.contains("tauri::") && !trimmed.starts_with("//") {
                out.push(format!("{}:{}", path.display(), n + 1));
            }
        }
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/command_center");
    let mut offenders: Vec<String> = Vec::new();
    let mut stack = vec![root];
    while let Some(current) = stack.pop() {
        for entry in std::fs::read_dir(&current).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                // `tests/` 是测试代码，另算。
                if path.file_name().is_some_and(|n| n != "tests") {
                    stack.push(path);
                }
            } else if path.extension().is_some_and(|e| e == "rs") {
                offenders_in(&path, &mut offenders);
            }
        }
    }
    assert!(
        offenders.is_empty(),
        "任务层里出现了界面框架的调用：{offenders:?}"
    );
}
