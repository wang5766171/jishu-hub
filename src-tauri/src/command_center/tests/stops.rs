//! 「停下的说明」（v0.10.2 需求15 批次02，02 的 17.1）：每个让步骤停下来等人的地方写一行
//! `step_stops`——原因类别、一句话、建议、是谁停的；步骤回到执行中 / 完成 / 跳过 / 取消时
//! 标成已解决；任务详情每一步带当前没解决的那一行（`stop_note`）。类别覆盖照 RB 的 26 条
//! 路径归并（`contract.md` 第 1 节的 `StopKind`）。

use super::support::*;
use crate::command_center::handle::HandleTrigger;
use crate::command_center::model::*;
use crate::command_center::prompts::FollowUpSource;

const BLOCKED_VERDICT: &str = r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#;
const REWORK: &str =
    r#"{"verdict": "rework", "note": "缺测试", "rework_instruction": "补上接口测试"}"#;
const CONTINUE: &str = r#"{"action": "continue", "reason": "中止不是它的错，让它接着做"}"#;
const HOLD: &str = r#"{"action": "hold", "reason": "先放一放，等上游定了再说"}"#;

/// 一步当前没解决的「停下的说明」。
fn note_of(h: &Harness, task: &Task, title: &str) -> Option<StopNote> {
    h.svc
        .get_task(&task.id)
        .unwrap()
        .steps
        .iter()
        .find(|s| s.title == title)
        .unwrap_or_else(|| panic!("找不到步骤「{title}」"))
        .stop_note
        .clone()
}

/// 一步的全部说明行（旧的新的都在）。
fn rows_of(h: &Harness, task: &Task, title: &str) -> Vec<(StopNote, Option<i64>)> {
    let step = h.step(&task.id, title);
    h.store.all_step_stops(&step.id).unwrap()
}

fn kind_of(note: &StopNote) -> StopKind {
    note.kind
}

#[test]
fn stop_rows_supersede_and_keep_history() {
    let (store, _path, _dir) = temp_db();
    let mut task = sample_task("t1", TaskStatus::Active);
    task.status = TaskStatus::Active;
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("s1", "t1", StepStatus::Running);
    store.insert_step(&step).unwrap();

    // 第一行：疑似卡住。
    store
        .add_step_stop(
            "t1",
            "s1",
            StopKind::Stuck,
            "步骤 1「干活」已经有 10 分钟没有新进展",
            None,
            StopBy::System,
            100,
            None,
        )
        .unwrap();
    assert_eq!(
        store.open_stop_of("s1").unwrap().map(|n| n.kind),
        Some(StopKind::Stuck)
    );
    // 第二行（新的说明取代旧的）：主会话上报。
    store
        .add_step_stop(
            "t1",
            "s1",
            StopKind::LeadEscalated,
            "步骤 1「干活」主会话看过，认为要你来定：缺口令",
            None,
            StopBy::Lead,
            200,
            None,
        )
        .unwrap();
    let open = store.open_stop_of("s1").unwrap().unwrap();
    assert_eq!(
        (open.kind, open.by, open.at),
        (StopKind::LeadEscalated, StopBy::Lead, 200)
    );
    // 旧行留着（已解决），新行没解决。
    let all = store.all_step_stops("s1").unwrap();
    assert_eq!(all.len(), 2, "同一步骤的多行都留着");
    assert_eq!(all[0].0.kind, StopKind::Stuck);
    assert_eq!(
        all[0].1,
        Some(200),
        "被新行取代的那行用取代它的那行的时刻标掉"
    );
    assert_eq!(all[1].1, None, "当前这行还没解决");
    // 任务详情带当前没解决的那一行。
    let detail = store.get_task_detail("t1").unwrap().unwrap();
    assert_eq!(
        detail.steps[0].stop_note.as_ref().map(kind_of),
        Some(StopKind::LeadEscalated)
    );
    // 解决之后详情里就是空。
    store.resolve_step_stops("s1", None, 300).unwrap();
    assert!(store.open_stop_of("s1").unwrap().is_none());
    let detail = store.get_task_detail("t1").unwrap().unwrap();
    assert_eq!(detail.steps[0].stop_note, None);
}

/// 你在步骤的会话里点了停止（`user_stop`）：写一行；点「推进」让它接着跑，行就解决了。
#[tokio::test]
async fn a_user_stop_writes_a_note_and_advancing_resolves_it() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_user_abort(&key);
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let note = note_of(&h, &task, "干活").expect("人停的也有一行说明");
    assert_eq!((note.kind, note.by), (StopKind::UserStop, StopBy::User));
    assert!(note.text.contains("你在这一步的会话里点了停止"));
    assert_eq!(
        note.suggestion.as_deref(),
        Some("要继续，点「推进」或「重试」")
    );

    // 推进：步骤回到执行中，说明解决。
    h.svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(
        note_of(&h, &task, "干活"),
        None,
        "回到执行中：stop_note 为空"
    );
    let rows = rows_of(&h, &task, "干活");
    assert!(rows
        .iter()
        .any(|(n, r)| n.kind == StopKind::UserStop && r.is_some()));
}

/// 被系统中止（`system_abort`）：说明写明不是你操作的，建议「让它接着做」。
#[tokio::test]
async fn a_system_abort_writes_a_note() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let note = note_of(&h, &task, "干活").expect("系统中止的要有说明");
    assert_eq!(
        (note.kind, note.by),
        (StopKind::SystemAbort, StopBy::System)
    );
    assert!(note.text.contains("被系统中止"));
    assert!(note.text.contains("不是你操作的"));
    assert_eq!(note.suggestion.as_deref(), Some("让它接着做"));
}

/// 你点了打断（`user_interrupt`）。
#[tokio::test]
async fn a_user_interrupt_writes_a_note() {
    let h = Harness::new();
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    h.svc.interrupt_step(&step.id).await.unwrap();
    h.settle().await;
    let note = note_of(&h, &task, "干活").expect("打断要有说明");
    assert_eq!(
        (note.kind, note.by),
        (StopKind::UserInterrupt, StopBy::User)
    );
    assert!(note.text.contains("被你打断了"));
}

/// 你点了跳过（`user_skip`）：跳过是终态，写下来就已解决——面板上不再挂，历史里有。
#[tokio::test]
async fn a_user_skip_leaves_a_resolved_note() {
    let h = Harness::new();
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    h.svc.skip_step(&step.id).await.unwrap();
    h.settle().await;
    assert_eq!(note_of(&h, &task, "干活"), None, "终态动作不挂在面板上");
    let rows = rows_of(&h, &task, "干活");
    let skip = rows
        .iter()
        .find(|(n, _)| n.kind == StopKind::UserSkip)
        .expect("历史里留着「你跳过的」");
    assert_eq!(skip.0.by, StopBy::User);
    assert!(skip.1.is_some(), "写下来就已解决");
}

/// 应用重启打断、不自动重试（`restart`）。
#[tokio::test]
async fn a_restart_interruption_writes_a_note() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::ManualReview).await;
    let second = h.reopen();
    second
        .svc
        .set_settings(CcSettings {
            auto_retry_after_restart: false,
            ..CcSettings::default()
        })
        .unwrap();
    second.svc.recover().await.unwrap();
    second.settle().await;
    let note = note_of(&second, &task, "干活").expect("重启打断要有说明");
    assert_eq!((note.kind, note.by), (StopKind::Restart, StopBy::System));
    assert!(note.text.contains("应用重启时被中断"));
}

/// 执行中出错（`turn_error`）：已经有产出后出错。人工审核下处置只记建议，
/// 说明换成主会话看过的那一行（建议用它写的、来路记主会话）。
#[tokio::test]
async fn a_turn_error_note_carries_the_leads_advice_under_manual_review() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::ManualReview).await;
    h.push(
        &key,
        vec![
            text_event("装到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    until(|| note_of(&h, &task, "干活").is_some()).await;
    // 引擎先记的那一行。
    let rows = rows_of(&h, &task, "干活");
    let error_row = rows
        .iter()
        .find(|(n, _)| n.kind == StopKind::TurnError)
        .expect("执行中出错要有说明");
    assert_eq!(error_row.0.by, StopBy::System);
    // 分派者的建议到了之后：同一类、来路换成主会话、建议是它写的。
    until(|| {
        note_of(&h, &task, "干活")
            .as_ref()
            .is_some_and(|n| n.by == StopBy::Lead)
    })
    .await;
    let note = note_of(&h, &task, "干活").unwrap();
    assert_eq!(note.kind, StopKind::TurnError);
    assert!(note.suggestion.is_some(), "人工审核：建议用主会话写的");
    h.settle().await;
}

/// 连续没跑起来（`not_started`）：说明建议「重试」。
#[tokio::test]
async fn a_not_started_step_writes_a_note() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::ManualReview).await;
    let mut sends: usize = 1;
    for _ in 0..2 {
        let key = h.step_key(&h.step(&task.id, "干活")).await;
        fail_turn(&h, &key, "进程崩溃");
        h.tick_now().await;
        let scheduled = (sends + 1) as u32;
        until(|| h.step(&task.id, "干活").attempt >= scheduled).await;
        sends += 1;
        let target = sends;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while h.executor_sends().len() < target {
            assert!(
                std::time::Instant::now() < deadline,
                "自动重试没有发起（第 {target} 次）"
            );
            h.clock.advance_secs(1);
            yield_a_few().await;
        }
    }
    let key = h.step_key(&h.step(&task.id, "干活")).await;
    fail_turn(&h, &key, "进程还是崩溃");
    h.tick().await;
    h.wait_step_status(&task.id, "干活", StepStatus::Failed)
        .await;
    h.settle().await;
    let note = note_of(&h, &task, "干活").expect("连续没跑起来要有说明");
    assert_eq!((note.kind, note.by), (StopKind::NotStarted, StopBy::System));
    assert!(note.text.contains("连续 3 次都没有跑起来"));
    assert_eq!(note.suggestion.as_deref(), Some("重试"));
}

/// 依赖的步骤没完成（`deps_blocked`）。
#[tokio::test]
async fn a_deps_blocked_step_writes_a_note() {
    let h = Harness::new();
    let task = h.create(Tier::ManualReview).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "装依赖", PROJECT_A, &[]),
            ("s2", "写代码", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let key = h.step_key(&h.step(&task.id, "装依赖")).await;
    h.push(
        &key,
        vec![
            text_event("装到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    h.wait_step_status(&task.id, "装依赖", StepStatus::Failed)
        .await;
    h.settle().await;
    // 失败落地之后的下一轮巡检才看得到下游被挡。
    h.tick_now().await;
    until(|| {
        note_of(&h, &task, "写代码")
            .as_ref()
            .is_some_and(|n| n.kind == StopKind::DepsBlocked)
    })
    .await;
    let note = note_of(&h, &task, "写代码").unwrap();
    assert_eq!(note.by, StopBy::System);
    assert!(note.text.contains("在等「装依赖」"));
    assert!(note.suggestion.as_deref().unwrap().contains("跳过"));
    h.settle().await;
}

/// 疑似卡住（`stuck`）也留一行（全托管下分派者随后会看，看完按它的结论换行）。
#[tokio::test]
async fn a_stuck_step_writes_a_note() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| {
        rows_of(&h, &task, "干活")
            .iter()
            .any(|(n, _)| n.kind == StopKind::Stuck)
    })
    .await;
    let stuck_row = rows_of(&h, &task, "干活")
        .into_iter()
        .find(|(n, _)| n.kind == StopKind::Stuck)
        .unwrap();
    assert_eq!(stuck_row.0.by, StopBy::System);
    assert!(stuck_row.0.text.contains("疑似卡住"));
    h.settle().await;
}

/// 复核判受阻（`executor_blocked`，来路记主会话）；上报之后换成主会话请你定
/// （`lead_escalated`），它写的那句就是说明。
#[tokio::test]
async fn a_blocked_verdict_then_escalation_notes_who_stopped_it() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(n, BLOCKED_VERDICT).await;
    // 复核判受阻的那一行先落。
    until(|| {
        rows_of(&h, &task, "干活")
            .iter()
            .any(|(n, _)| n.kind == StopKind::ExecutorBlocked && n.by == StopBy::Lead)
    })
    .await;
    // 处置（测试里默认回「交给人」）之后：说明是主会话请你定，那句是它写的。
    until(|| {
        note_of(&h, &task, "干活")
            .as_ref()
            .is_some_and(|n| n.kind == StopKind::LeadEscalated)
    })
    .await;
    let note = note_of(&h, &task, "干活").unwrap();
    assert_eq!(
        (note.kind, note.by),
        (StopKind::LeadEscalated, StopBy::Lead)
    );
    assert!(note.text.contains("主会话看过，认为要你来定"));
    h.settle().await;
}

/// 返工超限（`review_rework_exhausted`）。
#[tokio::test]
async fn rework_exhaustion_writes_a_note() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::ManualReview).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    h.tick().await;
    let native = "native-1";
    for _ in 0..3 {
        let n = h.dispatcher_calls() + 1;
        h.push(native, vec![text_event("又写完了"), complete_event()]);
        h.tick_now().await;
        h.await_dispatcher(n).await;
        h.dispatcher_reply(n, REWORK).await;
        yield_a_few().await;
    }
    until(|| {
        rows_of(&h, &task, "干活")
            .iter()
            .any(|(n, _)| n.kind == StopKind::ReviewReworkExhausted)
    })
    .await;
    let row = rows_of(&h, &task, "干活")
        .into_iter()
        .find(|(n, _)| n.kind == StopKind::ReviewReworkExhausted)
        .unwrap();
    assert_eq!(row.0.by, StopBy::Lead, "返工超限是分派者判的");
    h.settle().await;
}

/// 等你答复（`awaiting_answer`）：人工审核转述的说明带分派者的建议；你答复后行解决。
#[tokio::test]
async fn an_awaiting_answer_note_resolves_when_the_user_answers() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::ManualReview).await;
    h.push(
        &key,
        vec![interaction_event(
            "q-1",
            &[("a", "方案甲"), ("b", "方案乙")],
        )],
    );
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        r#"{"summary": "执行者想知道登录用哪种令牌", "suggestion": "option:b", "reason": "乙更稳妥"}"#,
    )
    .await;
    let note = note_of(&h, &task, "干活").expect("等你答复要有说明");
    assert_eq!(
        (note.kind, note.by),
        (StopKind::AwaitingAnswer, StopBy::Lead)
    );
    assert!(note.text.contains("需要你答复"));
    assert!(note.suggestion.as_deref().unwrap().contains("方案乙"));

    let id = h.request(0).id;
    h.svc
        .answer_request(&id, AnswerValue::Option("b".into()))
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(note_of(&h, &task, "干活"), None, "答复落地：说明解决");
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
    let _ = step;
}

/// 自动处置次数用尽（`auto_gave_up`）：次数设成 0，出状况直接留给人。
#[tokio::test]
async fn zero_handles_writes_a_gave_up_note() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 0,
            ..confirm_off()
        })
        .unwrap();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(n, BLOCKED_VERDICT).await;
    until(|| {
        note_of(&h, &task, "干活")
            .as_ref()
            .is_some_and(|n| n.kind == StopKind::AutoGaveUp)
    })
    .await;
    let note = note_of(&h, &task, "干活").unwrap();
    assert_eq!(note.by, StopBy::System);
    h.settle().await;
}

/// 暂缓（`paused`）：用户暂缓的说明建议「取消暂缓，或跳过」；取消暂缓时解决。
#[tokio::test]
async fn pausing_writes_a_note_and_releasing_resolves_it() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "另一件", PROJECT_B, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let second = h.step(&task.id, "另一件");
    h.svc.hold_step(&second.id).await.unwrap();
    let note = note_of(&h, &task, "另一件").expect("暂缓要有说明");
    assert_eq!((note.kind, note.by), (StopKind::Paused, StopBy::User));
    assert!(note.text.contains("已暂缓"));
    assert_eq!(note.suggestion.as_deref(), Some("取消暂缓，或跳过这一步"));

    h.svc.release_step(&second.id).await.unwrap();
    assert_eq!(note_of(&h, &task, "另一件"), None, "取消暂缓：说明解决");
}

/// 分派者暂缓排队中的步骤（`paused`，来路记主会话）：上游被你跳过、下游被挡，
/// 它选了先放一放。
#[tokio::test]
async fn a_lead_hold_writes_a_paused_note_by_the_lead() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(HOLD.to_string())]);
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "上游", PROJECT_A, &[]),
            ("s2", "下游", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let upstream = h.step(&task.id, "上游");
    h.svc.skip_step(&upstream.id).await.unwrap();
    h.settle().await;
    h.tick_now().await;
    until(|| {
        note_of(&h, &task, "下游")
            .as_ref()
            .is_some_and(|n| n.kind == StopKind::Paused)
    })
    .await;
    let note = note_of(&h, &task, "下游").unwrap();
    assert_eq!(
        (note.kind, note.by),
        (StopKind::Paused, StopBy::Lead),
        "主会话暂缓的，来路记主会话"
    );
    assert_eq!(h.step(&task.id, "下游").status, StepStatus::Paused);
    h.settle().await;
}

/// 人亲手停的步骤，主会话不能替人继续（E43，02 的 15.2）：回它一句写明原因，
/// 这一步停给人，不再问第二遍。
#[tokio::test]
async fn the_lead_cannot_continue_a_user_stopped_step() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(CONTINUE.to_string())]);
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    h.svc.interrupt_step(&step.id).await.unwrap();
    h.settle().await;
    assert_eq!(
        note_of(&h, &task, "干活").map(|n| n.by),
        Some(StopBy::User),
        "人停的在先"
    );
    let sends_before = h.executor_sends().len();

    // 引擎拿着「被系统中止」的处置轮问它，它选了 continue：被拒。
    h.svc
        .clone()
        .auto_handle(
            step.id.clone(),
            HandleTrigger::Interrupted {
                reason: "重派时上一轮还没收场".to_string(),
            },
        )
        .await;
    until(|| h.has_event("这一步是人停的，要继续请人点推进或重试")).await;
    assert_eq!(
        h.step(&task.id, "干活").status,
        StepStatus::Interrupted,
        "步骤不动，停给人"
    );
    assert_eq!(
        h.executor_sends().len(),
        sends_before,
        "没有替人把新一轮发出去"
    );
    assert!(h.handle_sends().len() == 1, "只问了一遍，没有再问第二遍");
    h.settle().await;
}
