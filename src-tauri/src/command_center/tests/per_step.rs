//! v0.10.1 需求4「任务指挥台优化完善」的引擎单测：按步骤指定执行智能体（S1–S9、T1–T5）、
//! 出方案那一轮被人停止（L4）、出方案超时之后文字的去向与重试（L3）。
//!
//! 对应用例编号：B01-CU-3 / 4 / 7 / 8 / 9 / 10 / 11。档案库迁移（v6 → v7）在 `tests/store.rs` 一侧的守卫。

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
        known_agents: vec![EXECUTOR.to_string(), OTHER.to_string(), CODEX.to_string()],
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
fn spawn_replan(
    h: &Harness,
    task_id: &str,
    instruction: &str,
) -> tokio::task::JoinHandle<Result<Task, String>> {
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
    assert_eq!(
        ExecutorMode::parse_or_default(" Per-Step "),
        ExecutorMode::Unified
    );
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

/// v0.10.3 需求1（确认29）：确认门只看「直接开始执行」——执行者方式不再参与，
/// 分步指定的旧档案就算存着 auto_run 也照它跑；没勾的照旧停在「方案待确认」。
#[test]
fn runs_automatically_only_looks_at_the_auto_run_flag() {
    let mut task = sample_task("t", TaskStatus::Dispatching);
    task.executor_mode = ExecutorMode::PerStep;
    task.auto_run = true;
    assert!(
        executor_mode::runs_automatically(&task),
        "执行者方式退休了：分步指定的旧档案也按 auto_run 跑"
    );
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
        "不勾自动执行的任务：方案待确认"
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
    let changed = h
        .svc
        .set_step_agent(&s2.id, Some(OTHER), None)
        .await
        .unwrap();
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
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[1].text,
        "步骤 2「写测试」的执行者由 Claude Code 改为 Codex"
    );

    // 改回默认执行者。
    let back = h.svc.set_step_agent(&s2.id, None, None).await.unwrap();
    assert_eq!(back.agent_id, None);
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[2].text,
        "步骤 2「写测试」的执行者由 Codex 改回默认执行者（Jishu Agent）"
    );

    // 开始执行：第 1 步在跑，它不能再换；第 2 步还没开始，能换。
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    let running = h.step(&task.id, "干活");
    assert_eq!(running.status, StepStatus::Running);
    let error = h
        .svc
        .set_step_agent(&running.id, Some(OTHER), None)
        .await
        .unwrap_err();
    assert!(
        error.contains("只有还没开始的步骤可以换执行者") && error.contains("执行中"),
        "{error}"
    );
    assert_eq!(
        h.step(&task.id, "干活").agent_id,
        None,
        "被拒绝时什么都不改"
    );
    // 换成和现在一样的：什么都不做，也不多记一条。
    let before = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len();
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(),
        before
    );

    // 空白串 = 改回默认。
    h.svc
        .set_step_agent(&s2.id, Some("   "), None)
        .await
        .unwrap();
    assert_eq!(h.step(&task.id, "写测试").agent_id, None);

    // 任务已取消：不能再换。
    h.svc.cancel_task(&task.id).await.unwrap();
    let error = h
        .svc
        .set_step_agent(&s2.id, Some(OTHER), None)
        .await
        .unwrap_err();
    assert!(error.contains("任务已取消"), "{error}");
    assert!(h
        .svc
        .set_step_agent("no-such-step", Some(OTHER), None)
        .await
        .is_err());
}

/// v0.10.3 需求1：执行者方式没了，统一档案的任务也能按步骤换（E25 / E27 跟着退休）；
/// 换成的人记进数据集，来源「你后来改的」。
#[tokio::test]
async fn a_unified_task_now_accepts_per_step_executors() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let s1 = h.step(&task.id, "干活");
    h.svc
        .set_step_agent(&s1.id, Some(OTHER), None)
        .await
        .expect("统一任务也能换执行者了");
    assert_eq!(h.step(&task.id, "干活").agent_id, Some(OTHER.to_string()));
    let changed = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT);
    assert_eq!(changed.len(), 1, "时间线记一条");
    let records = h
        .store
        .list_dispatch_records_for(&[OTHER.to_string()], &[])
        .unwrap();
    assert_eq!(records.len(), 1, "数据集记一笔");
    assert_eq!(records[0].source.as_deref(), Some("changed"));
    assert_eq!(records[0].previous_agent.as_deref(), None);
    assert_eq!(records[0].agent_id, OTHER);
}

/// 走查 B2（P1）的服务层钉子：统一任务的步骤换执行者时给的模型一起生效（命令层不再按
/// 执行者方式分支丢模型），时间线同一句里带「模型用 …」。
#[tokio::test]
async fn a_unified_task_step_carries_the_model_when_the_executor_changes() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let s1 = h.step(&task.id, "干活");
    let model = ModelRef {
        provider: "zhipu".to_string(),
        model: "glm-5.4".to_string(),
    };
    let next = h
        .svc
        .set_step_agent(&s1.id, Some(OTHER), Some(&model))
        .await
        .expect("统一任务换执行者也带模型");
    assert_eq!(next.provider.as_deref(), Some("zhipu"));
    assert_eq!(next.model.as_deref(), Some("glm-5.4"));
    assert_eq!(h.step(&task.id, "干活").model.as_deref(), Some("glm-5.4"));
    let changed = &events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[0];
    assert!(changed.text.contains("模型用"), "{}", changed.text);
}

/// 叫不出显示名时时间线上写「未知智能体」，不露内部代号。
#[tokio::test]
async fn the_timeline_never_shows_an_agent_id() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    let s1 = h.step(&task.id, "干活");
    h.svc
        .set_step_agent(&s1.id, Some(OTHER), None)
        .await
        .unwrap();
    let text = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)[0]
        .text
        .clone();
    assert_eq!(
        text,
        "步骤 1「干活」的执行者由 默认执行者（未知智能体） 改为 未知智能体"
    );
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
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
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
    assert_eq!(
        by_title("干活").executor_model,
        Some(ModelRef {
            provider: "provider-x".to_string(),
            model: "model-x".to_string()
        })
    );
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
    assert_eq!(
        executor_mode::task_model_applies(step.agent_id.as_deref(), &task),
        None
    );
    // 任务没定格：都是空。
    task.executor_model = None;
    assert_eq!(executor_mode::task_model_applies(None, &task), None);
    // 只有还没开始的步骤能换（E26）；已暂缓也没开跑，照旧能换（v0.10.2 需求15，contract 第 3 节）。
    for (status, expected) in [
        (StepStatus::Queued, true),
        (StepStatus::Ready, true),
        (StepStatus::Paused, true),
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
        assert_eq!(
            executor_mode::can_switch_executor(&step),
            expected,
            "{status:?}"
        );
    }
}

// ── v0.10.2 需求15 第 8 条：每一步可以选模型 ─────────────────────────────

/// 步骤自己记的模型优先（02 第 8 条）：记了就用它（换没换执行者都一样）；没记的照旧——
/// 没换执行者的带任务定格的，换了的带它自己的激活模型。只填一半不算记了。
#[test]
fn the_step_own_model_wins_over_the_task_rules() {
    let mut task = sample_task("t", TaskStatus::Active);
    task.executor_provider = Some("provider-x".to_string());
    task.executor_model = Some("model-x".to_string());
    let mut step = sample_step("t-s1", "t", StepStatus::Queued);
    assert_eq!(
        executor_mode::launch_model(&step, &task),
        Some(ModelRef {
            provider: "provider-x".to_string(),
            model: "model-x".to_string()
        }),
        "没自己记的：照旧带任务定格的"
    );
    // 换了执行者又没自己记的：不带任务定格的（用它自己的激活模型）。
    step.agent_id = Some(CODEX.to_string());
    assert_eq!(executor_mode::launch_model(&step, &task), None);
    // 自己记了：优先，换没换执行者都一样。
    step.provider = Some("provider-y".to_string());
    step.model = Some("model-y".to_string());
    assert_eq!(
        executor_mode::launch_model(&step, &task),
        Some(ModelRef {
            provider: "provider-y".to_string(),
            model: "model-y".to_string()
        })
    );
    step.agent_id = None;
    assert_eq!(
        executor_mode::launch_model(&step, &task),
        Some(ModelRef {
            provider: "provider-y".to_string(),
            model: "model-y".to_string()
        }),
        "没换执行者时自己记的也压过任务定格的"
    );
    // 只填一半（只有服务商没有模型）：不算记了，照旧。
    step.provider = None;
    assert_eq!(
        executor_mode::launch_model(&step, &task),
        Some(ModelRef {
            provider: "provider-x".to_string(),
            model: "model-x".to_string()
        })
    );
}

/// 人在确认面板给某一步选了模型：发起那一轮用它，详情里「这一步实际用的模型」也是它。
/// 时间线只说模型（没换执行者）；模型和执行者的改动都不算一版修订（02 第 7 条第 4 点）。
#[tokio::test]
async fn a_step_with_its_own_model_launches_with_it() {
    let h = Harness::new();
    let mut req = per_step_request(Tier::FullAuto);
    req.executor_provider = Some("provider-x".to_string());
    req.executor_model = Some("model-x".to_string());
    let task = h.create_with(req).await;
    h.dispatch_plan(&task.id, &plan_with(&[("s1", "干活", PROJECT_A, &[], "")]))
        .await;

    // 确认面板上给这一步选了模型（哪家模型在不在候选里由命令层校验，任务层只存）。
    let s1 = h.step(&task.id, "干活");
    h.svc
        .set_step_agent(
            &s1.id,
            None,
            Some(&ModelRef {
                provider: "provider-y".to_string(),
                model: "model-y".to_string(),
            }),
        )
        .await
        .unwrap();
    let picked = h.step(&task.id, "干活");
    assert_eq!(picked.provider.as_deref(), Some("provider-y"));
    assert_eq!(picked.model.as_deref(), Some("model-y"));
    let events = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT);
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0].text, "步骤 1「干活」的模型用「provider-y · model-y」",
        "只动了模型：一句话只说模型"
    );

    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    h.settle().await;
    let sends = h.executor_sends();
    assert_eq!(sends.len(), 1);
    assert_eq!(
        sends[0].provider.as_deref(),
        Some("provider-y"),
        "发起用步骤自己记的"
    );
    assert_eq!(sends[0].model.as_deref(), Some("model-y"));

    let detail = h.svc.get_task(&task.id).unwrap();
    assert_eq!(
        detail.steps[0].executor_model,
        Some(ModelRef {
            provider: "provider-y".to_string(),
            model: "model-y".to_string()
        }),
        "详情里「这一步实际用的模型」：会话没锁定时显示它自己记的"
    );
}

/// 主智能体重出方案时人选的模型不丢（02 第 8 条第 5 点）：改了的步骤原地更新（模型列不碰），
/// 没改的行根本不动。
#[tokio::test]
async fn a_replan_keeps_the_model_you_picked_for_a_step() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    let s1 = h.step(&task.id, "干活");
    h.svc
        .set_step_agent(
            &s1.id,
            None,
            Some(&ModelRef {
                provider: "provider-y".to_string(),
                model: "model-y".to_string(),
            }),
        )
        .await
        .unwrap();

    // 重出方案：s1 的标题改了（这一行要原地更新），s2 没动。
    let replan = spawn_replan(&h, &task.id, "把第 1 步的标题改一下");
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
    let s1 = h.step(&task.id, "干活改");
    assert_eq!(
        s1.provider.as_deref(),
        Some("provider-y"),
        "改写是原地更新：人选的模型不丢"
    );
    assert_eq!(s1.model.as_deref(), Some("model-y"));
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
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(),
        1
    );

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
    assert_eq!(
        s2.agent_id.as_deref(),
        Some(CODEX),
        "新方案没写：沿用原来的指定"
    );
    assert_eq!(h.step(&task.id, "干活改").agent_id, None);
    assert_eq!(
        events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT).len(),
        1,
        "沿用不算变化，不多记一条"
    );
    // 主智能体这次看得见每一步现在的执行者（T2）。
    let replan_send = h.dispatcher_send(2);
    let prompt = strip_lead_marker(&replan_send.message);
    assert!(
        prompt.contains("s2「写测试」 状态：排队中；项目："),
        "{prompt}"
    );
    assert!(prompt.contains("；执行者：codex"), "{prompt}");
    assert!(
        prompt.contains("；执行者：默认（executor-agent）"),
        "{prompt}"
    );
    assert!(prompt.contains("执行者由你自己配"), "{prompt}");
    assert!(
        prompt.contains("可以写进 agent 的执行智能体（id，原样写）：other-agent、codex"),
        "{prompt}"
    );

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
    // 序号按这一步此刻的写（v0.10.2 需求15：改写是原地更新，编号不动）。
    assert_eq!(
        events[1].text,
        format!(
            "{}的执行者由 Codex 改为 Claude Code（主智能体按你的要求改的）",
            h.step(&task.id, "写测试").label()
        )
    );
    // 已落地的方案记录随新方案一起记下（会话里的卡片跟着更新）。
    assert!(
        h.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
            .count()
            >= 2
    );
}

// ── T1 / T2 / T5：主智能体的话术 ────────────────────────────────────────

/// v0.10.3 需求1：出方案时「执行智能体」一节是一段「你自己配」，写明四级顺序；
/// 调整方案的「当前方案」里每个任务都写出执行者（不再按方式分支）。
#[test]
fn the_lead_is_told_to_pick_executors_itself_in_four_levels() {
    let projects = vec![KnownProject {
        path: PROJECT_A.to_string(),
        name: "alpha".to_string(),
    }];
    let agents = vec![EXECUTOR.to_string(), OTHER.to_string(), CODEX.to_string()];

    let per_step = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Initial,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "目标",
            acceptance: None,
            instruction: "",
            current: &[],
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
    assert!(per_step.contains("执行者由你自己配：每个任务、每一步都由你来定谁做"));
    assert!(per_step.contains("1. 用户这次点名的：目标或要求里写明了谁负责什么，照用户的写；"));
    assert!(per_step.contains("2. 用户以前说过的："));
    assert!(per_step.contains("3. 其余的按推荐："));
    assert!(per_step.contains("4. 推荐里没有的：agent 留空，用默认执行者（executor-agent）。"));
    assert!(per_step.contains("可以写进 agent 的执行智能体（id，原样写）：other-agent、codex"));
    assert!(per_step.contains("agent_source（\"named\" 你点名的 / \"previous\" 按你以前说的）"));

    // 除默认的之外没有别的可用执行智能体：明说。
    let alone_agents = [EXECUTOR.to_string()];
    let alone = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Initial,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "目标",
            acceptance: None,
            instruction: "",
            current: &[],
            history: &[],
            projects: &projects,
            projects_locked: false,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents: &alone_agents,
            corrective: None,
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    );
    assert!(alone.contains("除默认的之外，目前没有别的可用执行智能体：agent 一律留空。"));

    // 安排下一批：同一个「你自己配」的规矩。
    let batch = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Batch,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "目标",
            acceptance: None,
            instruction: "要求",
            current: &[],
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
    assert!(batch.contains("执行者由你自己配：每个任务、每一步都由你来定谁做"));
    assert!(batch.contains("可以写进 agent 的执行智能体（id，原样写）：other-agent、codex"));

    // 调整方案（T2）：每个任务都写出现在的执行者（不再按方式分支）。
    let mut task = sample_task("t", TaskStatus::Active);
    task.executor_mode = ExecutorMode::PerStep;
    let mut assigned = sample_step("t-s2", "t", StepStatus::Queued);
    assigned.agent_id = Some(CODEX.to_string());
    let steps = vec![sample_step("t-s1", "t", StepStatus::Completed), assigned];
    let replan = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Replan,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "目标",
            acceptance: None,
            instruction: "第 2 步换成 Claude Code",
            current: &steps,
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
    assert!(
        replan.contains("s1「步骤 t-s1」 状态：已完成；项目："),
        "{replan}"
    );
    assert!(
        replan.contains("；执行者：默认（executor-agent）"),
        "{replan}"
    );
    assert!(replan.contains("；执行者：codex"), "{replan}");
    // 当前方案每一步都写执行者（不再按方式分支）。
}

/// v0.10.3 需求1：人在会话里和主智能体商量时，说明块里写「执行者由你自己配」的四级顺序与
/// 贴标签的 tag 动作约定；指定了执行者的步骤照旧列出来（每个任务都写，不再按方式分支）。
#[test]
fn the_talk_block_tells_the_lead_how_executors_are_decided() {
    use crate::command_center::talk::{talk_context_block, talk_context_block_with, LeadHandoff};
    let unified = sample_task("t", TaskStatus::Active);
    let block = talk_context_block(&unified, &[]);
    assert!(
        block.contains("【执行者】这个任务每一步的执行者由你自己配，顺序：你点名的 → 你以前说过的 → 按推荐 → 默认（默认是 executor-agent"),
        "{block}"
    );
    assert!(block.contains("交一个 type 为 \"tag\" 的动作"));
    assert!(!block.contains("{{default}}"), "占位符都填上了");
    assert!(!block.contains("统一执行者"), "执行者方式的措辞退了");

    let mut per_step = sample_task("t2", TaskStatus::Active);
    per_step.executor_mode = ExecutorMode::PerStep;
    let mut assigned = sample_step("t2-s2", "t2", StepStatus::Queued);
    assigned.position = 2;
    assigned.agent_id = Some(CODEX.to_string());
    let plain = sample_step("t2-s1", "t2", StepStatus::Running);
    let steps = vec![plain, assigned];
    let block = talk_context_block_with(
        &per_step,
        &steps,
        LeadHandoff::Tool,
        &Default::default(),
        &Default::default(),
    );
    assert!(
        block.contains("2. 「步骤 t2-s2」— 排队中；执行者：codex"),
        "{block}"
    );
    assert!(
        !block.contains("1. 「步骤 t2-s1」— 执行中；执行者"),
        "没写的 = 默认，不另写"
    );
    // 两种措辞（工具 / 动作块）都带这一节。
    let text = talk_context_block_with(
        &per_step,
        &steps,
        LeadHandoff::Text,
        &Default::default(),
        &Default::default(),
    );
    assert!(text.contains("【执行者】这个任务每一步的执行者由你自己配"));
}

/// 调整方案那一轮进行中，人在面板上改了某一步的执行者：方案落地时以库里此刻的为准，不被出方案之前的那份
/// 快照盖回去（v0.10.1 需求4 评审修复，D-P2-15）。以前落地是拿快照算好「沿用原指定」再整行写回，人改的
/// 那一笔被旧值盖掉，时间线上「改为 X」却还留着。
#[tokio::test]
async fn an_executor_changed_while_the_lead_was_replanning_survives_the_landing() {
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
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();

    // 主智能体在想新方案：引擎手里是它出方案之前读的那份步骤（「写测试」= codex）……
    let replan = spawn_replan(&h, &task.id, "第 1 步的标题改一下");
    h.await_dispatcher(2).await;
    // ……这期间人把「写测试」改成 Claude Code。
    h.svc
        .set_step_agent(&s2.id, Some(OTHER), None)
        .await
        .unwrap();
    // 新方案里 s2 没写执行者：沿用——沿用的是人最后改的那个，不是快照里的 codex。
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
    let landed = h.step(&task.id, "写测试");
    assert_eq!(
        landed.agent_id.as_deref(),
        Some(OTHER),
        "人改的执行者没被方案盖回去"
    );
    assert_eq!(h.step(&task.id, "干活改").agent_id, None);
    // 时间线：人改的那一笔在；落地没有再多记一笔。
    let texts = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT)
        .iter()
        .map(|event| event.text.clone())
        .collect::<Vec<_>>();
    assert_eq!(texts.len(), 2, "{texts:?}");
    assert!(texts[1].contains("由 Codex 改为 Claude Code"), "{texts:?}");

    // 再调整，出方案期间人又把它改回内置智能体；新方案里写了 codex：以新方案为准，「由谁改」从人最后
    // 改的那个算起（不是快照里的 Claude Code）。
    let replan = spawn_replan(&h, &task.id, "第 2 步换成 codex");
    h.await_dispatcher(3).await;
    let s2 = h.step(&task.id, "写测试");
    h.svc
        .set_step_agent(&s2.id, Some(EXECUTOR), None)
        .await
        .unwrap();
    h.dispatcher_reply(
        3,
        &plan_with(&[
            ("s1", "干活改", PROJECT_A, &[], ""),
            ("s2", "写测试", PROJECT_A, &["s1"], CODEX),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(
        h.step(&task.id, "写测试").agent_id.as_deref(),
        Some(CODEX),
        "新方案写了别的，以新方案为准"
    );
    let events = events_of_kind(&h, step_agent::STEP_AGENT_CHANGED_EVENT);
    assert_eq!(
        events.len(),
        4,
        "{:?}",
        events.iter().map(|e| e.text.clone()).collect::<Vec<_>>()
    );
    assert_eq!(
        events[3].text,
        format!(
            "{}的执行者由 Jishu Agent 改为 Codex（主智能体按你的要求改的）",
            h.step(&task.id, "写测试").label()
        )
    );
}

/// 调整方案那一轮进行中，某一步刚起跑（等并行名额的步骤这时排上了）：落地时按它此刻的状态算。执行中的步骤
/// 不会被当成「还没开始」删掉重插（那会留下一个没人管的执行回合、步骤再做一遍）；新方案里对它的改动
/// **默认不打断**（2026-12-26 批次06）：新标题记在行上、这一轮照跑，时间线上明说；没标 restart 就不停。
#[tokio::test]
async fn a_step_that_started_while_the_lead_was_replanning_is_kept_as_it_runs() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_parallel_steps: 2,
            ..CcSettings::default()
        })
        .unwrap();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s0", "长活", PROJECT_A, &[]),
            ("s1", "另一件", PROJECT_A, &[]),
            ("s2", "排队中", PROJECT_A, &[]),
        ]),
    )
    .await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "长活").status, StepStatus::Running);
    assert_eq!(h.step(&task.id, "另一件").status, StepStatus::Running);
    let waiting = h.step(&task.id, "排队中");
    assert_eq!(waiting.status, StepStatus::Ready, "名额满了，等着");
    assert_eq!(h.executor_sends().len(), 2);

    // 主智能体按它看到的样子（「排队中」还没开始）想新方案……
    let replan = spawn_replan(&h, &task.id, "第三步的标题改一下");
    h.await_dispatcher(2).await;
    // ……这期间人打断了「长活」：空出一个名额，「排队中」起跑了。
    let s0 = h.step(&task.id, "长活");
    h.svc.interrupt_step(&s0.id).await.unwrap();
    h.tick().await;
    assert_eq!(h.step(&task.id, "排队中").status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 3);
    let waiting_key = h.step_key(&waiting).await;

    // 方案到了：第三步被改写（主智能体以为它还没开始）——没标 restart，在跑的默认不打断。
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s0", "长活", PROJECT_A, &[]),
            ("s1", "另一件", PROJECT_A, &[]),
            ("s2", "排队中改", PROJECT_A, &[]),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();
    h.settle().await;
    // 行还是这一行、标题换成新的（记在行上，下一次派发生效）；状态不动、那一轮不被中止。
    let kept = h
        .steps(&task.id)
        .into_iter()
        .find(|step| step.id == waiting.id)
        .expect("行还是这一行");
    assert_eq!(
        (kept.status, kept.title.as_str()),
        (StepStatus::Running, "排队中改")
    );
    assert!(
        h.has_event("这些步骤正在执行、新方案改了它们的内容但没标 restart，不打断"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(
        !h.launcher.aborts().iter().any(|key| key == &waiting_key),
        "没标 restart 不中止那一轮：{:?}",
        h.launcher.aborts()
    );
    h.tick().await;
    assert_eq!(h.executor_sends().len(), 3, "没有重新派发");
    assert_eq!(h.steps(&task.id).len(), 3);
    assert_eq!(h.svc.last_tick_error(), None);
}

// ── 侧边面板 / 方案卡片的数据 ────────────────────────────────────────────

/// 右上角「任务」面板要知道这个任务是不是分步指定（统一的不显示执行者）。
#[tokio::test]
async fn the_side_panel_data_carries_the_executor_mode() {
    let h = Harness::new();
    let task = gated_per_step(&h).await;
    let s2 = h.step(&task.id, "写测试");
    h.svc
        .set_step_agent(&s2.id, Some(CODEX), None)
        .await
        .unwrap();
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
        h.svc
            .lead_task_for_session(&lead_key)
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
        h.svc
            .lead_task_for_session(&unified_key)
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
        vec![
            text_event("写到一半的方案"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "点一次就停：引擎不再自己重来");
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.steps(&task.id).is_empty());
    assert!(
        h.has_event("你点了停止，这次没有拿到方案，任务需要你处理"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(h.has_event("可以重试、调整方案或取消任务"));
    assert!(!h.has_event("正在重试"), "不再写「正在重试」");
    assert_eq!(h.svc.attention_count().unwrap(), 1);

    // 重试：任务转回「分派中」，分派者被再请一次；方案落地。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let retried = retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 2);
    assert_eq!(
        retried.status,
        TaskStatus::Confirming,
        "这个任务没勾自动执行：方案出来等人确认"
    );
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
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.settle().await;

    // 已经有方案的任务不走重试（用重新分派）。
    let planned = gated_per_step(&h).await;
    assert!(h
        .svc
        .retry_plan(&planned.id)
        .await
        .unwrap_err()
        .contains("已经有方案"));
    assert!(h
        .svc
        .retry_plan(&planned.id)
        .await
        .unwrap_err()
        .contains("重新分派"));

    // 正在出方案的不用重试。
    let busy = h.create(Tier::FullAuto).await;
    assert!(h
        .svc
        .retry_plan(&busy.id)
        .await
        .unwrap_err()
        .contains("正在出方案"));

    // 已取消的不能重试。
    h.svc.cancel_task(&task.id).await.unwrap();
    assert!(h
        .svc
        .retry_plan(&task.id)
        .await
        .unwrap_err()
        .contains("已取消"));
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
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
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
    assert!(
        h.has_event("出方案超过 600 秒还没拿到可执行的方案"),
        "{}",
        h.texts().join(" | ")
    );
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
    assert!(
        !h.has_kind("talk_failed"),
        "超时那一轮的结束不算人的那一轮收场"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 超时之后人重试：上一轮还没停，就按人的这个决定先把它停下；它收场之后才发新一轮、重新出方案。
///
/// 评审 D 的 P1-1 指出这条以前从头到尾没推上一轮的收场——迟到的收场落在换过的追踪上会出什么事，由下一条
/// （`retrying_after_a_timeout_is_not_undone_by_the_stale_turns_late_end`）盯着。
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
    assert!(
        h.launcher.aborts().is_empty(),
        "人没有点重试：引擎不碰那一轮"
    );

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    until(|| h.launcher.aborts() == vec![key.clone()]).await;
    h.wait_event("先把它停下").await;
    // 上一轮收场（被中止）之后，新一轮才发得出去。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(
        h.launcher.aborts(),
        vec![key.clone()],
        "上一轮被停下，只停这一回"
    );
    assert_eq!(h.steps(&task.id).len(), 1, "新的一轮出了方案");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止") && !texts.contains("被引擎中止"),
        "{texts}"
    );
}

/// 时间往前走 `ms` 毫秒：先让引擎把手上的事做完（它可能正要登记一个「等到几点」），再拨时钟，再让它把
/// 被叫醒之后的事做完。
async fn time_passes(h: &Harness, ms: i64) {
    let_the_engine_catch_up().await;
    h.clock.advance(ms);
    let_the_engine_catch_up().await;
}

/// 上一轮被要求停下之后一直不收场：等一个宽限期就不再等，这一轮没有发出去。任务回到「需要你处理」，
/// 时间线上写明原因、不写成「你点了停止」；重试的调用带着一句说明回来，不卡死。之后那一轮收了场，
/// 人再点一次重试就照常出方案。
#[tokio::test]
async fn a_stale_turn_that_never_settles_means_no_new_turn_and_the_task_goes_back_to_attention() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    h.push(&key, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    until(|| h.launcher.aborts() == vec![key.clone()]).await;
    // 中止送出去了，可那一轮一直不收场：宽限期（15 秒）过了，引擎不再等。
    for _ in 0..3 {
        if retry.is_finished() {
            break;
        }
        time_passes(&h, 16_000).await;
    }
    assert!(retry.is_finished(), "上一轮不收场，重试不能一直挂着");
    let refused = retry.await.unwrap().unwrap_err();
    assert!(refused.contains("上一轮还没停下来"), "{refused}");
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "这一轮没有发出去");
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.steps(&task.id).is_empty());
    assert!(
        h.has_event("分派者上一轮还没停下来，这次没有重新出方案。可以重试、调整方案或取消任务"),
        "{}",
        h.texts().join(" | ")
    );
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止") && !texts.contains("正在重试"),
        "{texts}"
    );
    assert_eq!(h.svc.attention_count().unwrap(), 1);

    // 那一轮后来收场了（比如人在会话里点了停止）：记录撤掉，人再点一次重试就照常出方案。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(
        h.svc.waiting_ask(&task.id),
        None,
        "没人等的记录不留在引擎里"
    );
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1);
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(
        h.launcher.aborts().len(),
        1,
        "上一轮早已收场：这一次不用再停什么"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 超时之后人在主智能体的会话里说了话、那一轮还在跑：这时点重试，引擎停的只能是**它自己问的、已经不等了的**
/// 那一轮——人正说到一半的这一轮不碰，新的出方案排在它后面。以前「停上一轮」只看「这个任务的主智能体会话上
/// 有没有一轮在跑」，人的那一轮也会被它停下。
#[tokio::test]
async fn retrying_never_stops_a_turn_the_person_is_having_with_the_lead() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    let lead = "01a22e2e-lead-4c6d-9f10-aaaaaaaaaaaa";
    // 分派者的会话解析成真实会话号（档案里记下的就是它，人在里面说话按它认）。出方案那一轮还在等回音，
    // 这里只巡检、不等后台任务。
    h.push(
        &pending,
        vec![TapEvent::SessionResolved {
            native_id: lead.to_string(),
        }],
    );
    h.tick_now().await;
    h.push(lead, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    // 超时之后人在会话里说了一句话：这一轮从按下发送起拿着发言权。
    h.svc.begin_lead_turn(lead).await.expect("分派者会话");
    h.push(lead, vec![TapEvent::Thinking]);
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    // 等到重试那一侧真的换了状态再判，再让出余量看它确实停在人这一轮后面（不定时等状态：
    // 机器忙时 400 毫秒不够，2026-12-10 整包里红过一次「需要你处理 / 分派中」）。
    until(|| h.task(&task.id).status == TaskStatus::Dispatching).await;
    let_the_engine_catch_up().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    assert!(
        h.launcher.aborts().is_empty(),
        "人正在和主智能体说话：重试不停人这一轮"
    );
    assert_eq!(h.dispatcher_calls(), 1, "新的出方案排在人这一轮后面");
    assert!(!retry.is_finished());

    // 人这一轮答完了：新的出方案这才发出去。
    h.push(lead, vec![text_event("好的，我知道了"), complete_event()]);
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1, "新的出方案照常进行");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert!(h.launcher.aborts().is_empty(), "自始至终没停过任何一轮");
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("先把它停下") && !texts.contains("你点了停止"),
        "{texts}"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

// ── 发起本身超过了时限（评审 D 的 P2-16）─────────────────────────────────

/// 发起本身超过了这一轮的时限（引擎进程迟迟起不来），过了时限它才发起去：照「超时那一轮还在跑」对待——
/// 它余下的文字不发给界面，直到它收场。以前「连发起都没返回」的超时一律撤记录，那一轮随后发起去了，
/// 文字就以普通回答的样子流进会话。
#[tokio::test]
async fn a_turn_that_launches_only_after_the_deadline_is_kept_off_the_gui_until_it_ends() {
    let h = Harness::new();
    h.launcher.hold_send(1);
    let task = h.create(Tier::FullAuto).await;
    let_the_engine_catch_up().await;
    // 时限到了，发起还没返回：不把它一撤了之，再等一小会儿。
    time_passes(&h, 600_000).await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Dispatching,
        "宽限期内还没放弃这一轮"
    );
    time_passes(&h, 10_000).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);

    // 这时它发起去了：这一轮确实在跑。
    let key = h.launcher.key_of_send(1).expect("发起时用的键");
    h.launcher.release_send(1, Ok(()));
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;
    assert!(h.has_event("等待分派者回应超时，任务需要处理"));
    assert_eq!(
        h.svc.waiting_ask(&task.id),
        Some((1, true)),
        "等回音的记录留着（已超时）"
    );
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::PlanVisible);

    // 它余下的文字不发给界面（经接入层的事件门）；收场之后会话回到普通对话、记录撤掉。
    {
        use crate::agent::normalized::{NormalizedEvent, TurnEndReason};
        use crate::commands::command_center_launcher::{command_center_gate, Memo};
        let gate = command_center_gate(h.svc.clone(), Memo::default());
        let types = |events: Vec<NormalizedEvent>| {
            events
                .iter()
                .map(NormalizedEvent::event_type)
                .collect::<Vec<_>>()
        };
        let text = |delta: &str| NormalizedEvent::TextDelta {
            delta: delta.to_string(),
        };
        assert!(
            !types(gate(&[text("过了时限才流出来的方案")], &key)).contains(&"text_delta"),
            "文字扣下"
        );
        assert_eq!(
            types(gate(
                &[NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Complete,
                    usage: None,
                }],
                &key
            )),
            vec!["turn_complete"],
            "回合结束照发"
        );
        assert_eq!(
            types(gate(&[text("后来的对话")], &key)),
            vec!["text_delta"],
            "收场之后文字照发"
        );
    }
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::NotEngine);
    assert_eq!(h.svc.waiting_ask(&task.id), None);
    h.tick().await;
    h.settle().await;
    assert!(h.steps(&task.id).is_empty(), "迟到的文字不会被当成方案");
    assert!(
        !h.has_kind("talk_failed"),
        "超时那一轮的结束不算人的那一轮收场"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 发起在宽限期内以失败告终：这一轮不存在，会话不按出方案轮次对待；出方案循环照常再试一次。
#[tokio::test]
async fn a_launch_that_fails_inside_the_grace_leaves_the_session_untouched() {
    let h = Harness::new();
    h.launcher.hold_send(1);
    let task = h.create(Tier::FullAuto).await;
    let_the_engine_catch_up().await;
    time_passes(&h, 600_000).await;
    let key = h.launcher.key_of_send(1).expect("发起时用的键");
    h.launcher.release_send(1, Err("引擎起不来".to_string()));
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1, "第 2 次照常出方案");
    assert!(h.has_event("无法联系分派者：引擎起不来"));
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::NotEngine);
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

/// 发起到宽限期过了还没返回：说不准这一轮在不在——按没能发起收场（超时那一条路），等待记录和追踪都撤掉，
/// 不留一条会把后来的提问搅乱的追踪。它要是再晚些真发起去了，就是一个指挥台不管的回合（文字照发给界面：
/// 这是这条路上留着的口子，见修复报告）。
#[tokio::test]
async fn a_launch_that_never_returns_gives_up_after_the_grace() {
    let h = Harness::new();
    h.launcher.hold_send(1);
    let task = h.create(Tier::FullAuto).await;
    let_the_engine_catch_up().await;
    time_passes(&h, 600_000).await;
    time_passes(&h, 16_000).await;
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "超时不重试");
    assert!(h.has_event("等待分派者回应超时，任务需要处理"));
    let key = h.launcher.key_of_send(1).expect("发起时用的键");
    assert_eq!(h.svc.waiting_ask(&task.id), None);
    assert!(!h.svc.is_tracked(&key), "说不准在不在的那一轮：追踪不留");
    assert_eq!(h.svc.engine_turn_view(&key), EngineTurnView::NotEngine);
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 真实时间里给后台的落库留出时间：引擎里不等时钟的那些步骤（读档案、写档案）都做完。
/// 引擎自己的等待走假时钟，这里不拨它——拨了就分不清「引擎在等」和「引擎做完了」。
async fn let_the_engine_catch_up() {
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
}

/// 超时之后人重试，上一轮迟到的收场不能算到新一轮头上（v0.10.1 评审修复，D-P1-1）。
///
/// 事件先后照真机上会出的那一种摆：中止送出去之后，上一轮的「回合结束（被中止）」隔一会儿才到。
/// 以前新一轮不等它就发出去了，这个会话的回合追踪整个换成新的，迟到的收场落在新的追踪上——被判成
/// 「人点了停止」，新一轮的等待记录被它取走，任务又回到「需要你处理」，新一轮没人管。
#[tokio::test]
async fn retrying_after_a_timeout_is_not_undone_by_the_stale_turns_late_end() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 那一轮已经出了声：对运行时来说它确实在跑。
    h.push(&key, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let retry = tokio::spawn(async move { me.retry_plan(&task_id).await });
    // 人点了重试：上一轮被停下……
    until(|| h.launcher.aborts() == vec![key.clone()]).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    // ……可它的收场还没到。这段时间里新一轮不许发出去（引擎一个会话同一时刻只跑一轮）。
    let_the_engine_catch_up().await;
    assert_eq!(h.dispatcher_calls(), 1, "上一轮还没收场，新一轮不该发出去",);
    // 界面上照旧按「出方案超时」对待这个会话：它余下的文字不会以普通回答的样子流进会话。
    assert_eq!(
        h.svc.plan_turn_title(&key),
        Some("出方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
    );

    // 上一轮迟到的收场（被中止）这时才到。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    // 新一轮这才发出去；分派者照常给出方案。
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let retried = retry.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 2);
    assert_eq!(h.steps(&task.id).len(), 1, "新一轮照常出方案");
    assert_eq!(h.steps(&task.id)[0].title, "干活");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(retried.status, TaskStatus::Active);
    assert_eq!(h.svc.attention_count().unwrap(), 0);
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止"),
        "人点的是重试，不是停止：{texts}"
    );
    assert!(
        !texts.contains("被引擎中止"),
        "迟到的收场不写成一次失败：{texts}"
    );
    // 时间线上「没拿到方案」只有最初超时的那一次；重试之后没有再添一笔。
    assert_eq!(
        h.texts()
            .iter()
            .filter(|text| text.contains("没有拿到可执行的方案"))
            .count(),
        1,
        "{texts}"
    );
    assert!(
        h.has_event("先把它停下"),
        "引擎替人停了一轮，时间线上要让人知道：{texts}"
    );
    assert_eq!(
        h.svc.engine_turn_view(&key),
        EngineTurnView::NotEngine,
        "新一轮答完，会话回到普通对话"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 两个重试挤在一起：只有一个走得下去。后到的那个不停任何一轮（以前它可能把先到的那个**新一轮**停掉），
/// 也不用重试收场的名义再写一笔；任务只回到「分派中」一次。
#[tokio::test]
async fn two_retries_at_once_only_let_one_through() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    h.push(&key, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let first = tokio::spawn({
        let me = me.clone();
        let task_id = task_id.clone();
        async move { me.retry_plan(&task_id).await }
    });
    let second = tokio::spawn(async move { me.retry_plan(&task_id).await });
    // 赢了的那个停下上一轮，然后等它收场；输了的那个到这儿就回去了。
    until(|| h.launcher.aborts().len() == 1).await;
    let_the_engine_catch_up().await;
    assert_eq!(h.launcher.aborts(), vec![key.clone()], "只停上一轮这一次");
    assert_eq!(h.dispatcher_calls(), 1, "上一轮没收场，谁也不发新一轮");
    assert_eq!(h.svc.asks_ever(), 1, "引擎到这会儿只发过一个号：最初那一轮");
    assert_eq!(
        h.svc.waiting_ask(&task.id),
        Some((1, true)),
        "等回音的记录还是最初那一轮的（已经超时），输了的那个没往里放东西"
    );
    // 输了的那个已经带着一句话回去了；赢了的那个还在等上一轮收场（谁赢不一定）。
    let (winner, loser) = if first.is_finished() {
        (second, first)
    } else {
        (first, second)
    };
    assert!(!winner.is_finished(), "赢了的那个在等上一轮收场");
    let refused = loser.await.unwrap().unwrap_err();
    assert!(
        refused.contains("正在出方案"),
        "输了的那个说清楚为什么没动：{refused}"
    );
    assert_eq!(
        h.kinds()
            .iter()
            .filter(|kind| *kind == "plan_retry_requested")
            .count(),
        1,
        "只记一次重试",
    );

    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(h.dispatcher_key(2).await, key, "接着同一条会话问");
    assert_eq!(
        h.svc.waiting_ask(&task.id),
        Some((2, false)),
        "等回音的记录里只有赢家那一次的号"
    );
    assert_eq!(
        h.svc.asks_ever(),
        2,
        "引擎一共发过两个号：最初那一轮 + 赢家的新一轮"
    );
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let won = winner.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.svc.waiting_ask(&task.id), None, "答完了，记录撤掉");
    assert_eq!(h.steps(&task.id).len(), 1);
    assert_eq!(won.status, TaskStatus::Active);
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(h.dispatcher_calls(), 2, "只发出一轮新的");
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止") && !texts.contains("被引擎中止"),
        "{texts}"
    );
}

/// 超时之后人在卡上点「调整方案」（走重新分派）：和重试同样对待——先停上一轮，等它收场，再问。迟到的
/// 收场不会把这次调整打成「你点了停止，方案没有改动」。
#[tokio::test]
async fn adjusting_the_plan_after_a_timeout_waits_for_the_stale_turn_too() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    h.push(&key, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status == TaskStatus::Attention).await;
    h.settle().await;

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let replan = tokio::spawn(async move { me.replan_task(&task_id, "第一步先写测试").await });
    until(|| h.launcher.aborts() == vec![key.clone()]).await;
    let_the_engine_catch_up().await;
    assert_eq!(h.dispatcher_calls(), 1, "上一轮没收场，这次调整不发出去");
    assert!(h.has_kind("replan_requested"));

    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(h.dispatcher_key(2).await, key);
    h.dispatcher_reply(2, &plan(&[("s1", "写测试", PROJECT_A, &[])]))
        .await;
    replan.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1, "按调整后的要求出了方案");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止") && !texts.contains("方案没有改动"),
        "{texts}"
    );
}

/// 安排下一批时超时了（时间线上写着「可以再安排一次」）：再安排同样先停上一轮、等它收场，迟到的收场
/// 不会把这一批打成「你点了停止」。
#[tokio::test]
async fn arranging_the_next_batch_again_after_a_timeout_waits_for_the_stale_turn_too() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 主智能体那条会话的键（`key` 是执行者的）。
    let lead = h.dispatcher_key(1).await;
    // 做完这一步，任务走完。
    h.push(
        &key,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, r#"{"verdict": "done", "note": "做完了"}"#)
        .await;
    until(|| h.task(&task.id).status == TaskStatus::Done).await;

    // 安排下一批：出方案超时，这一批撤掉。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let batch = tokio::spawn(async move { me.add_batch(&task_id, "再写个文档").await });
    assert_eq!(h.dispatcher_key(3).await, lead);
    h.push(&lead, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.has_event("等待分派者回应超时，第 2 批没有安排成功")).await;
    assert!(batch.await.unwrap().unwrap_err().contains("超时"));
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);

    // 再安排一次：先停上一轮，等它收场。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let batch = tokio::spawn(async move { me.add_batch(&task_id, "再写个文档").await });
    until(|| h.launcher.aborts() == vec![lead.clone()]).await;
    let_the_engine_catch_up().await;
    assert_eq!(
        h.dispatcher_calls(),
        3,
        "上一轮没收场，这一批的方案不发出去"
    );
    h.push(
        &lead,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.dispatcher_reply(4, &plan(&[("s3", "写文档", PROJECT_A, &[])]))
        .await;
    batch.await.unwrap().unwrap();
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 2, "第二批安排上了");
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("你点了停止") && !texts.contains("没有安排成功。你"),
        "{texts}"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 引擎自己再问的时候上一轮还活着（两个步骤并行，一步的复核超时了，另一步这时做完）：引擎不替人停它，
/// 只等它收场；等到了再问。上一步迟到的复核结论不会被当成这一步的。
#[tokio::test]
async fn a_review_asked_while_an_earlier_ask_is_still_running_waits_for_it_and_never_stops_it() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &[]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "干活");
    let k1 = h.step_key(&s1).await;
    let s2 = h.step(&task.id, "写测试");
    let k2 = h.step_key(&s2).await;

    // 「干活」做完：请分派者复核（第 2 次问它）。
    h.push(
        &k1,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    let review = h.dispatcher_key(2).await;
    h.push(&review, vec![TapEvent::Thinking]);
    // 复核超时：引擎不等了，按执行者自己的说明判定；可主智能体那一轮还在跑。
    h.clock.advance_secs(600);
    until(|| h.has_kind("review_fallback")).await;
    h.settle().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);

    // 「写测试」这时也做完：它的复核要问主智能体，可上一轮还在跑——不发、只等，也不替人停它。
    h.push(
        &k2,
        vec![
            text_event("测试写完了\nSTEP_RESULT: done"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let_the_engine_catch_up().await;
    assert_eq!(
        h.dispatcher_calls(),
        2,
        "上一轮没收场，这一步的复核不发出去"
    );
    assert!(
        h.launcher.aborts().is_empty(),
        "引擎自己从不中止分派者的回合"
    );
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Running,
        "复核没出来之前这一步不收场"
    );

    // 上一轮这时收场，带着给「干活」的迟到的结论——不许当成「写测试」的复核结论。
    h.push(
        &review,
        vec![
            text_event(r#"{"verdict": "rework", "note": "给干活这一步的"}"#),
            complete_event(),
        ],
    );
    assert_eq!(h.dispatcher_key(3).await, review, "等到了才问");
    assert!(
        h.dispatcher_prompts()[2].contains("写测试"),
        "这一次问的是「写测试」的复核",
    );
    h.dispatcher_reply(3, r#"{"verdict": "done", "note": "测试写得不错"}"#)
        .await;
    h.settle().await;
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Completed,
        "按写给测试的那条结论收场"
    );
    assert_eq!(
        h.step(&task.id, "干活").status,
        StepStatus::Completed,
        "迟到的结论改不了已经收场的那一步"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    let texts = h.texts().join(" | ");
    assert!(
        !texts.contains("给干活这一步的"),
        "迟到的结论谁也不采纳：{texts}"
    );
}

/// 引擎自己再问的时候上一轮一直不收场：最多等这一问自己的时间，过了照「复核没完成」收场（按执行者
/// 自己的结论），不卡死，也不替人停它。
#[tokio::test]
async fn a_review_waits_no_longer_than_its_own_time_for_the_stale_turn() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &[]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "干活");
    let k1 = h.step_key(&s1).await;
    let s2 = h.step(&task.id, "写测试");
    let k2 = h.step_key(&s2).await;
    h.push(
        &k1,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    let review = h.dispatcher_key(2).await;
    h.push(&review, vec![TapEvent::Thinking]);
    h.clock.advance_secs(600);
    until(|| h.has_kind("review_fallback")).await;
    h.settle().await;

    // 第二步做完，它的复核排在后面等上一轮；上一轮一直不收场。
    h.push(
        &k2,
        vec![
            text_event("测试写完了\nSTEP_RESULT: done"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let_the_engine_catch_up().await;
    assert_eq!(h.dispatcher_calls(), 2);
    time_passes(&h, 601_000).await;
    h.settle().await;
    assert_eq!(
        h.dispatcher_calls(),
        2,
        "上一轮始终没收场：这一问没有发出去"
    );
    assert!(h.launcher.aborts().is_empty(), "引擎不替人停它");
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Completed,
        "复核没完成，按执行者自己的结论收场"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert!(
        h.has_event("分派者复核没有完成（分派者上一轮还没停下来，这一轮没有发出去）"),
        "{}",
        h.texts().join(" | ")
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

/// 出方案时人在重试之间看到的说法带着「第 k / 3 次」。
#[tokio::test]
async fn a_retry_between_attempts_says_which_try_it_is() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, "这不是方案").await;
    assert!(
        h.has_event("第 1 次没有拿到可执行的方案"),
        "{}",
        h.texts().join(" | ")
    );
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
    assert!(
        replan.await.unwrap().unwrap_err().contains("被中止"),
        "和以前「这一轮没正常结束（被中止）」一字不差"
    );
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
    assert_eq!(
        h.dispatcher_calls(),
        4,
        "出方案、调整、复核、安排：人每停一次，引擎都不重来"
    );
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
    assert_eq!(
        kinds(&gate(&[text("又一段迟到的文字")], &key)),
        Vec::<&str>::new()
    );

    // 那一轮结束：回合结束照发；之后会话回到普通对话，文字照发。
    assert_eq!(kinds(&gate(&[complete], &key)), vec!["turn_complete"]);
    assert_eq!(
        kinds(&gate(&[text("后来的对话")], &key)),
        vec!["text_delta"]
    );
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
        .insert_task(
            &sample_task("t-old", TaskStatus::Active),
            &TaskContext::default(),
        )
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

    // 退回 v6 的样子：没有「执行者方式」这一列（v8 加的「方案确认过没有」、v9 加的会话标记表和「已归档」也还没有）。
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "ALTER TABLE tasks DROP COLUMN plan_confirmed;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
             ALTER TABLE tasks DROP COLUMN executor_mode;
DROP TABLE plan_revisions;
             DROP TABLE step_stops;
             ALTER TABLE tasks DROP COLUMN plan_revision;
             ALTER TABLE tasks DROP COLUMN lead_seen_at;
             ALTER TABLE steps DROP COLUMN provider;
             ALTER TABLE steps DROP COLUMN model;
             ALTER TABLE tasks DROP COLUMN worktree_mode;
             ALTER TABLE tasks DROP COLUMN integration_branch;
             ALTER TABLE steps DROP COLUMN worktree_path;
             ALTER TABLE steps DROP COLUMN worktree_branch;
             ALTER TABLE steps DROP COLUMN base_commit;
             ALTER TABLE steps DROP COLUMN worktree_group;
             ALTER TABLE steps DROP COLUMN lease_owner;
             ALTER TABLE steps DROP COLUMN session_from;
             DROP TABLE live_instances;
             DROP TABLE IF EXISTS task_groups;

             DROP TABLE IF EXISTS interactions;
             ALTER TABLE tasks DROP COLUMN group_id;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
             PRAGMA user_version = 6;",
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
    assert_eq!(
        names,
        vec!["t-later", "t-old"],
        "按创建先后倒着列，一个不丢"
    );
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
