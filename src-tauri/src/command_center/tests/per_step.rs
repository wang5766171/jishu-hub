//! v0.10.1 需求4「任务指挥台优化完善」的引擎单测：按步骤指定执行智能体（S1–S9、T1–T5）、
//! 出方案那一轮被人停止（L4）、出方案超时之后文字的去向与重试（L3）。
//!
//! 对应清单：`docs/v0.10.1/需求4-任务指挥台优化完善/批次/批次01-实施/测试/测试清单.md`
//! 的 B01-CU-3 / 4 / 7 / 8 / 9 / 10 / 11。档案库迁移（v6 → v7）在 `tests/store.rs` 一侧的守卫。

use std::sync::Arc;

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::service::EngineTurnView;
use crate::command_center::{executor_mode, step_agent, ExecutorMode};

const OTHER: &str = "other-agent";
const CODEX: &str = "codex";

/// 一份分步指定、不定格模型之外都和 [`request`] 一样的建任务请求：方案出来停在「方案待确认」。
fn per_step_request(tier: Tier) -> CreateTaskRequest {
    CreateTaskRequest {
        executor_mode: ExecutorMode::PerStep,
        auto_run: false,
        known_agents: vec![
            EXECUTOR.to_string(),
            OTHER.to_string(),
            CODEX.to_string(),
        ],
        ..request(tier)
    }
}

/// 一份方案 JSON：每项是 (id, 标题, 项目, 依赖, 执行者；空串 = 留空)。
fn plan_with(steps: &[(&str, &str, &str, &[&str], &str)]) -> String {
    let items: Vec<String> = steps
        .iter()
        .map(|(id, title, project, deps, agent)| {
            let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
            format!(
                "{{\"id\": \"{id}\", \"title\": \"{title}\", \"instruction\": \"执行：{title}\", \
                 \"project\": \"{project}\", \"depends_on\": [{}], \"agent\": \"{agent}\"}}",
                deps.join(", ")
            )
        })
        .collect();
    format!(
        "{{\"title\": \"登录功能\", \"steps\": [{}]}}",
        items.join(", ")
    )
}

/// 建一个分步指定的任务、让分派者给出两步方案（都留空执行者），停在「方案待确认」。
async fn gated_per_step(h: &Harness) -> Task {
    let task = h.create_with(per_step_request(Tier::FullAuto)).await;
    h.dispatch_plan(
        &task.id,
        &plan_with(&[
            ("s1", "干活", PROJECT_A, &[], ""),
            ("s2", "写测试", PROJECT_A, &["s1"], ""),
        ]),
    )
    .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    task
}

/// 在后台发起重新分派（它要等分派者回话），返回可等待的句柄。
fn spawn_replan(h: &Harness, task_id: &str, instruction: &str) -> tokio::task::JoinHandle<Result<Task, String>> {
    let me = h.svc.clone();
    let task_id = task_id.to_string();
    let instruction = instruction.to_string();
    tokio::spawn(async move { me.replan_task(&task_id, &instruction).await })
}

fn events_of_kind(h: &Harness, kind: &str) -> Vec<TaskEvent> {
    h.events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|event| event.kind == kind)
        .cloned()
        .collect()
}

// ── S1 / S2：执行者方式 ──────────────────────────────────────────────────

#[test]
fn executor_mode_round_trips_and_unknown_values_fall_back_to_unified() {
    assert_eq!(ExecutorMode::Unified.as_str(), "unified");
    assert_eq!(ExecutorMode::PerStep.as_str(), "per_step");
    assert_eq!(ExecutorMode::parse("per_step"), Some(ExecutorMode::PerStep));
    assert_eq!(ExecutorMode::parse("unified"), Some(ExecutorMode::Unified));
    assert_eq!(ExecutorMode::parse("nonsense"), None);
    // 没给 / 怪值：按统一（引入之前的任务都是），不让一个坏值拖垮指挥台。
    assert_eq!(ExecutorMode::parse_or_default(""), ExecutorMode::Unified);
    assert_eq!(ExecutorMode::parse_or_default(" Per-Step "), ExecutorMode::Unified);
    assert_eq!(ExecutorMode::default(), ExecutorMode::Unified);
    // 跨端传输的名字。
    assert_eq!(
        serde_json::to_string(&ExecutorMode::PerStep).unwrap(),
        "\"per_step\""
    );
    assert_eq!(
        serde_json::from_str::<ExecutorMode>("\"per_step\"").unwrap(),
        ExecutorMode::PerStep
    );
    assert_eq!(ExecutorMode::PerStep.label(), "分步指定执行者");
}

/// B01-CU-9：分步指定的任务不能勾「直接开始执行」——建任务时就拦下；统一执行者的照旧直接开始。
#[tokio::test]
async fn a_per_step_task_cannot_start_automatically() {
    let h = Harness::new();
    let mut req = per_step_request(Tier::FullAuto);
    req.auto_run = true;
    let error = h.svc.create_task(req).await.unwrap_err();
    assert!(
        error.contains("按步骤指定执行者的任务") && error.contains("不能直接开始执行"),
        "{error}"
    );
    assert!(h.store.list_tasks().unwrap().is_empty(), "拦下时不建任务");

    // 统一执行者 + 直接开始：和原来一样，方案一出来就跑。
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(h.task(&task.id).executor_mode, ExecutorMode::Unified);
}

/// S2 的兜底：档案里就算存着「自动执行」，分步指定的任务方案落地也先过确认。
#[test]
fn a_per_step_task_never_runs_automatically_even_if_auto_run_is_stored() {
    let mut task = sample_task("t", TaskStatus::Dispatching);
    task.executor_mode = ExecutorMode::PerStep;
    task.auto_run = true;
    assert!(!executor_mode::runs_automatically(&task));
    task.executor_mode = ExecutorMode::Unified;
    assert!(executor_mode::runs_automatically(&task));
    task.auto_run = false;
    assert!(!executor_mode::runs_automatically(&task));
    let steps = vec![sample_step("t-s1", "t", StepStatus::Queued)];
    assert_eq!(
        crate::command_center::confirm::status_after_plan(
            !executor_mode::runs_automatically(&sample_task("t2", TaskStatus::Dispatching)),
            &steps,
            false
        ),
        TaskStatus::Confirming,
        "不勾自动执行的统一任务：方案待确认"
    );
}

/// 分步指定的任务出了方案一定停在「方案待确认」（B01-CU-9 的另一半）。
#[tokio::test]
async fn a_per_step_task_always_stops_at_the_plan_confirmation_gate() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    assert_eq!(h.steps(&task.id).len(), 2);
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    h.tick().await;
    assert_eq!(
        h.steps(&task.id)[0].status,
        StepStatus::Queued,
        "没点开始执行，一步都不跑"
    );
}

// ── S3 / S9：改某一步的执行者 ────────────────────────────────────────────

/// B01-CU-7：只能改还没开始的步骤；改了记一条时间线；改回默认执行者。
#[tokio::test]
async fn switching_a_step_executor_only_works_on_steps_that_have_not_started() {
    let h = Harness::new();
    // 接入层告诉引擎每家智能体叫什么（时间线上写显示名）。
    h.svc.set_agent_label_probe(Arc::new(|id: &str| {
        Some(match id {
            EXECUTOR => "Jishu Agent".to_string(),
            OTHER => "Claude Code".to_string(),
            _ => "Codex".to_string(),
        })
    }));
    let task = gated_per_step(&h).await;
    let s2 = h.step(&task.id, "写测试");
    assert_eq!(s2.agent_id, None, "方案留空 = 用默认执行者");

    // 换成别家：成功，记一条时间线。
    let changed = h.svc.set_step_agent(&s2.id, Some(OTHER)).await.unwrap();
    assert_eq!(changed.agent_id.as_deref(), Some(OTHER));
    assert_eq!(h.step(&task.id, "写测试").agent_id.as_deref(), Some(OTHER));
    let events = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].step_id.as_deref(), Some(s2.id.as_str()));
    assert_eq!(
        events[0].text,
        "步骤 2「写测试」的执行者由 默认执行者（Jishu Agent） 改为 Claude Code"
    );
    assert_eq!(events[0].data.as_ref().unwrap()["agent_id"], OTHER);
    // 任务状态不动。
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);

    // 再换成第三家：由上一家改为它。
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[1].text,
        "步骤 2「写测试」的执行者由 Claude Code 改为 Codex"
    );

    // 改回默认执行者。
    let back = h.svc.set_step_agent(&s2.id, None).await.unwrap();
    assert_eq!(back.agent_id, None);
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[2].text,
        "步骤 2「写测试」的执行者由 Codex 改回默认执行者（Jishu Agent）"
    );

    // 开始执行：第 1 步在跑，它不能再换；第 2 步还没开始，能换。
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    let running = h.step(&task.id, "干活");
    assert_eq!(running.status, StepStatus::Running);
    let error = h
        .svc
        .set_step_agent(&running.id, Some(OTHER))
        .await
        .unwrap_err();
    assert!(
        error.contains("只有还没开始的步骤可以换执行者") && error.contains("执行中"),
        "{error}"
    );
    assert_eq!(h.step(&task.id, "干活").agent_id, None, "被拒绝时什么都不改");
    // 换成和现在一样的：什么都不做，也不多记一条。
    let before = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len();
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    assert_eq!(events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(), before);

    // 空白串 = 改回默认。
    h.svc.set_step_agent(&s2.id, Some("   ")).await.unwrap();
    assert_eq!(h.step(&task.id, "写测试").agent_id, None);

    // 任务已取消：不能再换。
    h.svc.cancel_task(&task.id).await.unwrap();
    let error = h
        .svc
        .set_step_agent(&s2.id, Some(OTHER))
        .await
        .unwrap_err();
    assert!(error.contains("任务已取消"), "{error}");
    assert!(h
        .svc
        .set_step_agent("no-such-step", Some(OTHER))
        .await
        .is_err());
}

/// 统一执行者的任务不按步骤换（E25 / E27）：要分步指定，新建任务。
#[tokio::test]
async fn a_unified_task_refuses_per_step_executors() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let s1 = h.step(&task.id, "干活");
    let error = h.svc.set_step_agent(&s1.id, Some(OTHER)).await.unwrap_err();
    assert!(
        error.contains("这个任务是统一执行者") && error.contains("分步指定执行者"),
        "{error}"
    );
    assert_eq!(h.step(&task.id, "干活").agent_id, None);
    assert!(events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).is_empty());
}

/// 叫不出显示名时时间线上写「未知智能体」，不露内部代号。
#[tokio::test]
async fn the_timeline_never_shows_an_agent_id() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    let s1 = h.step(&task.id, "干活");
    h.svc.set_step_agent(&s1.id, Some(OTHER)).await.unwrap();
    let text = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[0].text.clone();
    assert_eq!(text, "步骤 1「干活」的执行者由 默认执行者（未知智能体） 改为 未知智能体");
    assert!(!text.contains(OTHER) && !text.contains(EXECUTOR));
}

// ── S8：换了执行者的步骤不带任务定格的模型 ──────────────────────────────

/// B01-CU-8：换了执行者的步骤不带任务定格的模型；用默认执行者的步骤照旧带。
#[tokio::test]
async fn a_step_with_another_executor_does_not_carry_the_frozen_model() {
    let h = Harness::new();
    let mut req = per_step_request(Tier::FullAuto);
    req.executor_provider = Some("provider-x".to_string());
    req.executor_model = Some("model-x".to_string());
    let task = h.create_with(req).await;
    h.dispatch_plan(
        &task.id,
        &plan_with(&[
            ("s1", "干活", PROJECT_A, &[], ""),
            ("s2", "写测试", PROJECT_B, &[], ""),
        ]),
    )
    .await;
    let s2 = h.step(&task.id, "写测试");
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    h.settle().await;

    let sends = h.executor_sends();
    assert_eq!(sends.len(), 2, "两步并行，各发起一轮");
    let default_turn = sends
        .iter()
        .find(|send| send.agent_id == EXECUTOR)
        .expect("默认执行者那一轮");
    assert_eq!(default_turn.provider.as_deref(), Some("provider-x"));
    assert_eq!(default_turn.model.as_deref(), Some("model-x"));
    let switched = sends
        .iter()
        .find(|send| send.agent_id == CODEX)
        .expect("换了执行者那一轮：发给它自己的智能体");
    assert_eq!(switched.provider, None, "不带任务定格的服务商");
    assert_eq!(switched.model, None, "不带任务定格的模型");

    // 详情里「这一步实际用的模型」：换了的步骤不再冒充任务定格的那个。
    let detail = h.svc.get_task(&task.id).unwrap();
    let by_title = |title: &str| detail.steps.iter().find(|s| s.title == title).unwrap();
    assert_eq!(by_title("干活").executor_model, Some(ModelRef {
        provider: "provider-x".to_string(),
        model: "model-x".to_string()
    }));
    assert_eq!(by_title("写测试").executor_model, None);
}

#[test]
fn the_frozen_model_follows_the_executor_rule() {
    let mut task = sample_task("t", TaskStatus::Active);
    task.executor_provider = Some("provider-x".to_string());
    task.executor_model = Some("model-x".to_string());
    let mut step = sample_step("t-s1", "t", StepStatus::Queued);
    assert!(!executor_mode::switched_executor(&step, &task));
    assert!(executor_mode::task_model_applies(step.agent_id.as_deref(), &task).is_some());
    // 写的正是默认那一个：不算换。
    step.agent_id = Some(EXECUTOR.to_string());
    assert!(!executor_mode::switched_executor(&step, &task));
    // 空白串当作没写。
    step.agent_id = Some("  ".to_string());
    assert!(!executor_mode::switched_executor(&step, &task));
    // 换成别家：不带任务定格的模型。
    step.agent_id = Some(CODEX.to_string());
    assert!(executor_mode::switched_executor(&step, &task));
    assert_eq!(executor_mode::task_model_applies(step.agent_id.as_deref(), &task), None);
    // 任务没定格：都是空。
    task.executor_model = None;
    assert_eq!(executor_mode::task_model_applies(None, &task), None);
    // 只有还没开始的步骤能换（E26）。
    for (status, expected) in [
        (StepStatus::Queued, true),
        (StepStatus::Ready, true),
        (StepStatus::Running, false),
        (StepStatus::Completed, false),
        (StepStatus::Failed, false),
        (StepStatus::Interrupted, false),
        (StepStatus::Blocked, false),
        (StepStatus::Skipped, false),
        (StepStatus::Cancelled, false),
    ] {
        let mut step = sample_step("t-s3", "t", status);
        step.status = status;
        assert_eq!(executor_mode::can_switch_executor(&step), expected, "{status:?}");
    }
}

// ── T4 / S9：重新出方案不冲掉手工指定 ───────────────────────────────────

/// B01-CU-10：新方案没写 agent、而这一步之前已经指定了执行者 → 沿用；写了别的 → 以新方案为准，
/// 并记一条时间线。
#[tokio::test]
async fn a_replan_keeps_the_executor_you_picked_unless_the_new_plan_names_another() {
    let h = Harness::new();
    h.svc.set_agent_label_probe(Arc::new(|id: &str| {
        Some(match id {
            EXECUTOR => "Jishu Agent".to_string(),
            OTHER => "Claude Code".to_string(),
            _ => "Codex".to_string(),
        })
    }));
    let task = gated_per_step(&h).await;
    let s2 = h.step(&task.id, "写测试");
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    assert_eq!(events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(), 1);

    // 调整方案：新方案里 s2 没写 agent（主智能体照原样输出，但漏写了）——手工指定不丢。
    let replan = spawn_replan(&h, &task.id, "第 1 步的标题改一下");
    h.dispatcher_reply(
        2,
        &plan_with(&[
            ("s1", "干活改", PROJECT_A, &[], ""),
            ("s2", "写测试", PROJECT_A, &["s1"], ""),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();
    h.settle().await;
    let s2 = h.step(&task.id, "写测试");
    assert_eq!(s2.agent_id.as_deref(), Some(CODEX), "新方案没写：沿用原来的指定");
    assert_eq!(h.step(&task.id, "干活改").agent_id, None);
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(),
        1,
        "沿用不算变化，不多记一条"
    );
    // 主智能体这次看得见每一步现在的执行者（T2）。
    let replan_send = h.dispatcher_send(2);
    let prompt = strip_lead_marker(&replan_send.message);
    assert!(prompt.contains("s2「写测试」 状态：排队中；项目："), "{prompt}");
    assert!(prompt.contains("；执行者：codex"), "{prompt}");
    assert!(prompt.contains("；执行者：默认（executor-agent）"), "{prompt}");
    assert!(prompt.contains("agent 一律留空"), "{prompt}");
    assert!(prompt.contains("可以指定的执行智能体（id）：other-agent、codex"), "{prompt}");

    // 再调整：新方案里 s2 写了别的执行者——以新方案为准，记一条时间线（主智能体按你的要求改的）。
    let replan = spawn_replan(&h, &task.id, "第 2 步换成 Claude Code");
    h.dispatcher_reply(
        3,
        &plan_with(&[
            ("s1", "干活改", PROJECT_A, &[], ""),
            ("s2", "写测试", PROJECT_A, &["s1"], OTHER),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.step(&task.id, "写测试").agent_id.as_deref(), Some(OTHER));
    let events = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT);
    assert_eq!(events.len(), 2);
    // 序号按这一步此刻的写（改写过的步骤在方案里重新排到后面，这是合并方案的既有规矩）。
    assert_eq!(
        events[1].text,
        format!(
            "{}的执行者由 Codex 改为 Claude Code（主智能体按你的要求改的）",
            h.step(&task.id, "写测试").label()
        )
    );
    // 已落地的方案记录随新方案一起记下（会话里的卡片跟着更新）。
    assert!(h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
        .count()
        >= 2);
}

// ── T1 / T2 / T5：主智能体的话术 ────────────────────────────────────────

/// B01-CU-11 / T1：出方案时「执行智能体」一节按执行者方式二选一；调整方案的「当前方案」里每一步写出执行者。
#[test]
fn the_lead_is_told_who_executes_and_never_picks_on_its_own() {
    let projects = vec![KnownProject {
        path: PROJECT_A.to_string(),
        name: "alpha".to_string(),
    }];
    let agents = vec![EXECUTOR.to_string(), OTHER.to_string(), CODEX.to_string()];

    let per_step = crate::command_center::prompts::dispatch_prompt(
        "目标",
        None,
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::PerStep,
        &agents,
        None,
    );
    assert!(per_step.contains("这个任务按步骤指定执行者"));
    assert!(per_step.contains("你不要自行挑选，agent 一律留空（留空 = 用默认：executor-agent）"));
    assert!(per_step.contains("用户明确要求把某一步换成某个执行智能体时，照做"));
    assert!(per_step.contains("原样把它的 id 写回那一步的 agent"));
    assert!(per_step.contains("可以指定的执行智能体（id）：other-agent、codex"));

    // 除默认的之外没有别的可用执行智能体：明说。
    let alone = crate::command_center::prompts::dispatch_prompt(
        "目标",
        None,
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::PerStep,
        &[EXECUTOR.to_string()],
        None,
    );
    assert!(alone.contains("除默认的之外，目前没有别的可用执行智能体"));

    // 统一执行者（T5）：不列别的，不替人挑。
    let unified = crate::command_center::prompts::dispatch_prompt(
        "目标",
        None,
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::Unified,
        &agents,
        None,
    );
    assert!(unified.contains("这个任务是统一执行者"));
    assert!(unified.contains("你不要指定执行者，agent 一律留空"));
    assert!(!unified.contains(OTHER) && !unified.contains(CODEX));

    // 安排下一批（E30）：同一个规矩。
    let batch = crate::command_center::batch_prompts::batch_prompt(
        "目标",
        None,
        "要求",
        &[],
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::PerStep,
        &agents,
        None,
    );
    assert!(batch.contains("这个任务按步骤指定执行者"));
    assert!(batch.contains("可以指定的执行智能体（id）：other-agent、codex"));

    // 调整方案（T2）：分步指定的任务，每一步写出现在的执行者；统一的任务不写。
    let mut task = sample_task("t", TaskStatus::Active);
    task.executor_mode = ExecutorMode::PerStep;
    let mut assigned = sample_step("t-s2", "t", StepStatus::Queued);
    assigned.agent_id = Some(CODEX.to_string());
    let steps = vec![sample_step("t-s1", "t", StepStatus::Completed), assigned];
    let replan = crate::command_center::prompts::replan_prompt(
        "目标",
        None,
        "第 2 步换成 Claude Code",
        &steps,
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::PerStep,
        &agents,
        None,
    );
    assert!(replan.contains("t-s1「步骤 t-s1」 状态：已完成；项目："), "{replan}");
    assert!(replan.contains("；执行者：默认（executor-agent）"), "{replan}");
    assert!(replan.contains("；执行者：codex"), "{replan}");
    assert!(replan.contains("用户已经指定过执行者的步骤"), "{replan}");

    let unified_replan = crate::command_center::prompts::replan_prompt(
        "目标",
        None,
        "改一下",
        &steps,
        &projects,
        false,
        EXECUTOR,
        ExecutorMode::Unified,
        &agents,
        None,
    );
    // 统一执行者的「当前方案」不写每一步的执行者（只有【执行智能体】那一节说它是统一执行者）。
    assert!(!unified_replan.contains("；执行者：默认"), "{unified_replan}");
    assert!(!unified_replan.contains("；执行者：codex"), "{unified_replan}");
    assert!(unified_replan.contains("【执行智能体】\n- 这个任务是统一执行者："));
}

/// T5：人在会话里和主智能体商量时，说明块里写明执行者方式（分步指定的还列出每一步指定的执行者）。
#[test]
fn the_talk_block_tells_the_lead_how_executors_are_decided() {
    use crate::command_center::talk::{talk_context_block, talk_context_block_with, LeadHandoff};
    let unified = sample_task("t", TaskStatus::Active);
    let block = talk_context_block(&unified, &[]);
    assert!(
        block.contains("【执行者方式】这个任务是统一执行者：所有步骤都由同一个执行智能体执行（executor-agent），不能逐步更换。"),
        "{block}"
    );
    assert!(block.contains("要分步指定得新建任务并在建任务时选「分步指定执行者」"));
    assert!(block.contains("不要为此调整方案"));
    assert!(!block.contains("{{default}}"), "占位符都填上了");

    let mut per_step = sample_task("t2", TaskStatus::Active);
    per_step.executor_mode = ExecutorMode::PerStep;
    let mut assigned = sample_step("t2-s2", "t2", StepStatus::Queued);
    assigned.position = 2;
    assigned.agent_id = Some(CODEX.to_string());
    let plain = sample_step("t2-s1", "t2", StepStatus::Running);
    let steps = vec![plain, assigned];
    let block = talk_context_block_with(&per_step, &steps, LeadHandoff::Tool);
    assert!(
        block.contains("【执行者方式】这个任务按步骤指定执行者：每一步用哪个执行智能体由用户决定，默认是 executor-agent。"),
        "{block}"
    );
    assert!(block.contains("用户要某一步换执行智能体时，照他说的调整方案"));
    assert!(block.contains("2. 「步骤 t2-s2」— 排队中；执行者：codex"), "{block}");
    assert!(!block.contains("1. 「步骤 t2-s1」— 执行中；执行者"), "没写的 = 默认，不另写");
    // 两种措辞（工具 / 动作块）都带这一节。
    let text = talk_context_block_with(&per_step, &steps, LeadHandoff::Text);
    assert!(text.contains("【执行者方式】这个任务按步骤指定执行者"));
}

// ── 侧边面板 / 方案卡片的数据 ────────────────────────────────────────────

/// 右上角「任务」面板要知道这个任务是不是分步指定（统一的不显示执行者）。
#[tokio::test]
async fn the_side_panel_data_carries_the_executor_mode() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    let s2 = h.step(&task.id, "写测试");
    h.svc.set_step_agent(&s2.id, Some(CODEX)).await.unwrap();
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    let s1 = h.step(&task.id, "干活");
    let key = h.step_key(&s1).await;

    let info = h.svc.step_for_session(&key).unwrap().expect("步骤会话");
    assert_eq!(info.executor_mode, ExecutorMode::PerStep);
    assert_eq!(info.executor_agent_id.as_deref(), Some(EXECUTOR));
    let brief = |title: &str| info.steps.iter().find(|s| s.title == title).unwrap();
    assert_eq!(brief("干活").agent_id, None);
    assert_eq!(brief("写测试").agent_id.as_deref(), Some(CODEX));

    // 主会话（分派者那条）的结论同样带着执行者方式。
    let lead_key = h.dispatcher_send(1).pending_key.clone().unwrap();
    assert_eq!(
        h.svc.lead_task_for_session(&lead_key)
            .unwrap()
            .unwrap()
            .executor_mode,
        ExecutorMode::PerStep
    );
    assert_eq!(h.svc.step_for_session("nobody").unwrap(), None);

    // 统一执行者的任务：面板据此不显示执行者。
    let next_call = h.dispatcher_calls() + 1;
    h.create_gated(Tier::FullAuto).await;
    let unified_key = h.dispatcher_key(next_call).await;
    assert_eq!(
        h.svc.lead_task_for_session(&unified_key)
            .unwrap()
            .unwrap()
            .executor_mode,
        ExecutorMode::Unified
    );
}

// ── L4：出方案期间点停止 ─────────────────────────────────────────────────

/// B01-CU-3：人点停止后引擎不自动重试；任务转「需要你处理」，原因写明是人点的停止；可以重试。
#[tokio::test]
async fn stopping_the_plan_turn_is_final_until_the_person_retries() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 人点了停止：那一轮被中止，不是引擎要求的中止。
    h.push(
        &key,
        vec![text_event("写到一半的方案"), TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "点一次就停：引擎不再自己重来");
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.steps(&task.id).is_empty());
    assert!(h.has_event("你点了停止，这次没有拿到方案，任务需要你处理"), "{}", h.texts().join(" | "));
    assert!(h.has_event("可以重试、调整方案或取消任务"));
    assert!(!h.has_event("正在重试"), "不再写「正在重试」");
    assert_eq!(h.svc.attention_count().unwrap(), 1);

    // 重试：任务转回「分派中」，分派者被再请一次；方案落地。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    h.dispatcher_reply(
        2,
        &plan(&[("s1", "干活", PROJECT_A, &[]), ("s2", "写测试", PROJECT_A, &["s1"])]),
    )
    .await;
    let retried = retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 2);
    assert_eq!(retried.status, TaskStatus::Confirming, "这个任务没勾自动执行：方案出来等人确认");
    assert_eq!(h.steps(&task.id).len(), 2);
    assert!(h.has_kind("plan_retry_requested"));
    assert_eq!(h.svc.attention_count().unwrap(), 0);
    // 收场那一笔还是 `dispatch_gave_up`：界面和场景包认它当「这次出方案结束了」。
    assert!(h.kinds().contains(&"dispatch_gave_up".to_string()));
}

/// 人点了停止、再点一次重试时任务已经取消：什么都不做，说清楚。
#[tokio::test]
async fn retrying_a_plan_refuses_tasks_that_do_not_qualify() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    h.push(&key, vec![TapEvent::TurnComplete { end: TurnEnd::Aborted }]);
    h.settle().await;

    // 已经有方案的任务不走重试（用重新分派）。
    let planned = gated_per_step(&h).await;
    assert!(h.svc.retry_plan(&planned.id).await.unwrap_err().contains("已经有方案"));
    assert!(h.svc.retry_plan(&planned.id).await.unwrap_err().contains("重新分派"));

    // 正在出方案的不用重试。
    let busy = h.create(Tier::FullAuto).await;
    assert!(h.svc.retry_plan(&busy.id).await.unwrap_err().contains("正在出方案"));

    // 已取消的不能重试。
    h.svc.cancel_task(&task.id).await.unwrap();
    assert!(h.svc.retry_plan(&task.id).await.unwrap_err().contains("已取消"));
    assert!(h.svc.retry_plan("no-such-task").await.is_err());
}

/// 引擎自己要求的中止不算「人点了停止」（引擎只在一处替人中止分派者的回合：人点了重试，先停下上一轮
/// 没等到结果的那一轮）：照旧当这一轮失败、走原有的重试。
#[tokio::test]
async fn an_abort_the_engine_asked_for_is_not_read_as_the_person_stopping() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 引擎这边先记下「是我要求中止的」。
    h.svc.mark_abort_requested(&key);
    h.push(&key, vec![TapEvent::TurnComplete { end: TurnEnd::Aborted }]);
    // 没当成人的停止：按「这一轮没拿到方案」走原有的重试（引擎在等第二次回话，这时不能 settle）。
    until(|| h.dispatcher_calls() >= 2).await;
    assert_eq!(h.dispatcher_calls(), 2, "引擎要求的中止照旧重试");
    assert!(!h.has_event("你点了停止"));
    assert!(
        h.has_event("第 1 次没有拿到可执行的方案：分派者这一轮被引擎中止"),
        "{}",
        h.texts().join(" | ")
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1, "重试的那一轮照常出方案");
}

// ── L3：出方案超时 ───────────────────────────────────────────────────────

/// B01-CU-4 的另一半 + L3：超时后那一轮还在跑，它余下的文字不再以普通回答的样子进会话，
/// 事件门照「出方案轮次」对待这个会话，直到它结束。
#[tokio::test]
async fn after_a_timeout_the_stale_plan_turn_stays_off_the_gui_until_it_ends() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 夶着一条分隔线：出方案轮次开头那一条已经发过。
    assert!(h.svc.take_plan_turn_announcement(&key).is_some());
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "超时不再重试：那一轮还在跑");
    assert!(h.has_event("等待分派者回应超时，任务需要处理"));
    assert!(h.has_event("出方案超过 600 秒还没拿到可执行的方案"), "{}", h.texts().join(" | "));
    assert!(h.has_event("可以重试、调整方案或取消任务"));

    // 那一轮还在跑：界面上照「出方案轮次」对待——文字拦下，思考与工具照发。
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::PlanVisible);
    assert!(h.svc.ui_followable_turn(&key, true));
    assert_eq!(
        h.svc.plan_turn_title(&key),
        Some("出方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
    );
    // 超时之后头一批事件里换一条分隔线，同一轮只换一次。
    let retitle = h.svc.take_plan_turn_retitle(&key).expect("换一条分隔线");
    assert!(matches!(
        retitle,
        crate::agent::normalized::NormalizedEvent::PhaseDivider { ref phase, .. }
            if phase == crate::command_center::talk::PLAN_TURN_PHASE
    ));
    assert!(h.svc.take_plan_turn_retitle(&key).is_none());

    // 那一轮迟到的文字：事件门照旧交给引擎、不采纳，也不当成人和分派者的对话。
    let sent = h.launcher.sends().len();
    h.push(&key, vec![text_event("{\"title\": \"迟到的方案\"}")]);
    h.tick().await;
    h.settle().await;
    assert_eq!(h.launcher.sends().len(), sent, "迟到的回复不再触发任何事");
    assert!(h.steps(&task.id).is_empty());
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(!h.has_kind("talk_failed"));

    // 那一轮结束：记录撤掉，会话回到普通对话。
    h.push(&key, vec![complete_event()]);
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::NotEngine);
    assert_eq!(h.svc.plan_turn_title(&key), None);
    h.tick().await;
    h.settle().await;
    assert!(!h.has_kind("talk_failed"), "超时那一轮的结束不算人的那一轮收场");
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 超时之后人重试：上一轮还没停，就按人的这个决定先把它停下，再重新出方案。
#[tokio::test]
async fn retrying_after_a_timeout_stops_the_stale_turn_first() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 那一轮已经出了声（思考过程）：对运行时来说它确实在跑。
    h.push(&key, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;
    assert!(h.launcher.aborts().is_empty(), "人没有点重试：引擎不碰那一轮");

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.launcher.aborts(), vec![key.clone()], "上一轮被停下");
    assert!(h.has_event("先停下上一轮没等到结果的出方案"));
    assert_eq!(h.steps(&task.id).len(), 1, "新的一轮出了方案");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

/// 出方案时人在重试之间看到的说法带着「第 k / 3 次」。
#[tokio::test]
async fn a_retry_between_attempts_says_which_try_it_is() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, "这不是方案").await;
    assert!(h.has_event("第 1 次没有拿到可执行的方案"), "{}", h.texts().join(" | "));
    assert!(h.has_event("，正在重试（第 1 / 3 次）"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1);
}

/// 带步骤的任务（调整方案 / 安排下一批）那一轮被人停止：方案没有改动，这一批撤掉，引擎不重试。
#[tokio::test]
async fn stopping_a_replan_or_a_batch_leaves_the_plan_untouched() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let replan = spawn_replan(&h, &task.id, "改一下");
    h.dispatcher_end(2, "", TurnEnd::Aborted).await;
    assert!(replan.await.unwrap().unwrap_err().contains("被中止"), "和以前「这一轮没正常结束（被中止）」一字不差");
    assert_eq!(h.dispatcher_calls(), 2, "不重试（1 次出方案 + 1 次调整）");
    assert!(h.has_event("你点了停止，方案没有改动"));
    assert_eq!(h.steps(&task.id).len(), 1);
    // 正在跑的步骤照常跑。
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);

    // 做完这一步，任务走完。
    h.push(&key, vec![text_event("做完了"), complete_event()]);
    h.tick_now().await;
    h.dispatcher_reply(3, r#"{"verdict": "done", "note": "做完了"}"#)
        .await;
    until(|| h.task(&task.id).status == TaskStatus::Done).await;

    // 安排下一批：停下的这一批撤掉。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let batch = tokio::spawn(async move { me.add_batch(&task_id, "再写个文档").await });
    h.dispatcher_end(4, "", TurnEnd::Aborted).await;
    assert!(batch.await.unwrap().unwrap_err().contains("被中止"));
    assert!(h.has_event("你点了停止，第 2 批没有安排成功"));
    assert_eq!(h.steps(&task.id).len(), 1, "这一批没有留下步骤");
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert_eq!(h.dispatcher_calls(), 4, "出方案、调整、复核、安排：人每停一次，引擎都不重来");
}

// ── 时间线上怎么写 ───────────────────────────────────────────────────────

#[test]
fn executor_change_text_names_both_sides() {
    let task = sample_task("t", TaskStatus::Active);
    let mut step = sample_step("t-s1", "t", StepStatus::Queued);
    step.title = "写测试".into();
    let name = |id: &str| id.to_uppercase();
    assert_eq!(
        step_agent::executor_change_text(&step, None, Some(CODEX), &task, name, false),
        "步骤 1「写测试」的执行者由 默认执行者（EXECUTOR-AGENT） 改为 CODEX"
    );
    assert_eq!(
        step_agent::executor_change_text(&step, Some(CODEX), None, &task, name, true),
        "步骤 1「写测试」的执行者由 CODEX 改回默认执行者（EXECUTOR-AGENT）（主智能体按你的要求改的）"
    );
    // 任务没记默认执行者：写明是空的，不编一个。
    let mut no_default = task.clone();
    no_default.executor_agent_id = None;
    assert_eq!(
        step_agent::executor_change_text(&step, None, Some(CODEX), &no_default, name, false),
        "步骤 1「写测试」的执行者由 默认执行者（） 改为 CODEX"
    );
}

// ── L3：事件门 ────────────────────────────────────────────────────────────

/// L3 的事件门那一段（接入层）：出方案超时之后那一轮还在跑，它余下的文字不再以普通回答的样子流进会话——
/// 思考照发、文字扣下，超时后头一批事件最前面换一条「已不再等待」的分隔线（只换一次）；那一轮结束之后
/// 会话回到普通对话，文字照发。
#[tokio::test]
async fn the_events_gate_keeps_a_timed_out_plan_turns_text_off_the_gui_until_it_ends() {
    use crate::agent::normalized::{NormalizedEvent, TurnEndReason};
    use crate::commands::command_center_launcher::{command_center_gate, Memo};

    let h = Harness::new();
    let gate = command_center_gate(h.svc.clone(), Memo::default());
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    let text = |delta: &str| NormalizedEvent::TextDelta {
        delta: delta.to_string(),
    };
    let thinking = NormalizedEvent::Thinking {
        delta: "想想怎么拆".to_string(),
    };
    let complete = NormalizedEvent::TurnComplete {
        reason: TurnEndReason::Complete,
        usage: None,
    };
    let kinds = |events: &[NormalizedEvent]| {
        events
            .iter()
            .map(NormalizedEvent::event_type)
            .collect::<Vec<_>>()
    };

    // 出方案轮次：头一批事件最前面一条「正在出方案」的分隔线；思考照发，文字扣下。
    assert_eq!(
        kinds(&gate(&[thinking.clone(), text("方案的一半")], &key)),
        vec!["phase_divider", "thinking"]
    );
    assert_eq!(kinds(&gate(&[text("另一半")], &key)), Vec::<&str>::new());

    // 超时：引擎不等了，任务转「需要你处理」。
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    // 超时之后那一轮余下的文字：还是不发给界面（以前记录一撤，之后的文字就以普通回答的样子流进会话页）；
    // 思考照发；头一批事件最前面换一条「已不再等待」的分隔线，同一轮只换一次。
    assert_eq!(
        kinds(&gate(&[text("迟到的文字"), thinking.clone()], &key)),
        vec!["phase_divider", "thinking"]
    );
    assert_eq!(kinds(&gate(&[text("又一段迟到的文字")], &key)), Vec::<&str>::new());

    // 那一轮结束：回合结束照发；之后会话回到普通对话，文字照发。
    assert_eq!(kinds(&gate(&[complete], &key)), vec!["turn_complete"]);
    assert_eq!(kinds(&gate(&[text("后来的对话")], &key)), vec!["text_delta"]);
    assert_eq!(h.svc.plan_turn_title(&key), None);
    h.tick().await;
    h.settle().await;
    assert!(h.steps(&task.id).is_empty(), "迟到的文字不会被当成方案");
    assert_eq!(h.svc.last_tick_error(), None);
}

// ── 档案库 v6 → v7 ────────────────────────────────────────────────────────

/// 档案库从 v7 之前的版本升上来：任务一个不丢，存量任务都是统一执行者（那一列是后来才加的）；
/// 升上来之后分步指定的任务写得进、读得出，整行覆盖也不丢。
#[test]
fn upgrading_the_archive_from_v6_keeps_tasks_and_reads_old_ones_as_unified() {
    use crate::command_center::schema::SCHEMA_VERSION;
    use crate::command_center::store::Store;
    let (store, path, _dir) = temp_db();
    store
        .insert_task(&sample_task("t-old", TaskStatus::Active), &TaskContext::default())
        .unwrap();
    let mut later = sample_task("t-later", TaskStatus::Attention);
    later.executor_mode = ExecutorMode::PerStep;
    store.insert_task(&later, &TaskContext::default()).unwrap();
    assert_eq!(
        store.get_task("t-later").unwrap().executor_mode,
        ExecutorMode::PerStep
    );
    // 整行覆盖（比较后再写的那条路）之后还是分步指定。
    let mut resumed = store.get_task("t-later").unwrap();
    resumed.status = TaskStatus::Dispatching;
    store
        .transition_task(&resumed, &[TaskStatus::Attention], None)
        .unwrap();
    assert_eq!(
        store.get_task("t-later").unwrap().executor_mode,
        ExecutorMode::PerStep
    );

    // 退回 v6 的样子：没有「执行者方式」这一列。
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "ALTER TABLE tasks DROP COLUMN executor_mode; PRAGMA user_version = 6;",
        )
        .unwrap();

    let upgraded = Store::open(&path).unwrap();
    let version: i64 = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let names: Vec<String> = upgraded
        .list_tasks()
        .unwrap()
        .into_iter()
        .map(|task| task.id)
        .collect();
    assert_eq!(names, vec!["t-later", "t-old"], "按创建先后倒着列，一个不丢");
    for id in ["t-old", "t-later"] {
        assert_eq!(
            upgraded.get_task(id).unwrap().executor_mode,
            ExecutorMode::Unified,
            "{id}：存量任务都是统一执行者"
        );
    }
    assert_eq!(upgraded.get_task("t-old").unwrap().title, "任务 t-old");

    // 升上来之后：分步指定写得进、读得出。
    let mut fresh = sample_task("t-fresh", TaskStatus::Pending);
    fresh.executor_mode = ExecutorMode::PerStep;
    upgraded
        .insert_task(&fresh, &TaskContext::default())
        .unwrap();
    assert_eq!(
        upgraded.get_task("t-fresh").unwrap().executor_mode,
        ExecutorMode::PerStep
    );
    // 再开一次无事发生。
    drop(upgraded);
    let again = Store::open(&path).unwrap();
    assert_eq!(again.list_tasks().unwrap().len(), 3);
    assert_eq!(
        again.get_task("t-fresh").unwrap().executor_mode,
        ExecutorMode::PerStep
    );
}
