//! v0.10.2 需求15（02 第 2 / 4 条）：人在界面上直接调整方案——追加 / 插入 / 编辑 / 挪动 / 删除。
//!
//! 每个操作都是 `Store` 上一个 `BEGIN IMMEDIATE` 事务（`step_edits.rs`）：读此刻的行 → 校验
//! （任务能调、步骤没开跑、依赖存在且不成环、项目目录存在）→ 原地写（id 不变）→ 重排编号 →
//! 记一版方案修订（actor 记 user）→ 写时间线；服务层成功后立刻巡检一次。要不要回「方案待确认」
//! 看审批档（02 第 4 节的规则表，见 `confirm::confirm_after_adjustment`）。
//!
//! 暂缓 / 取消暂缓不在这份里（不动方案，不记修订）：`step_edits.rs` 的 hold / release。

use rusqlite::Connection;

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::step_edits::{MoveDirection, NewStepContent, StepEditPatch};

/// 一个任务此刻的修订行：(revision, source, actor, summary)，旧前新后。
fn revisions_of(h: &Harness, task_id: &str) -> Vec<(i64, String, String, String)> {
    let conn = Connection::open(h.store.db_path()).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT revision, source, actor, summary FROM plan_revisions \
             WHERE task_id = ?1 ORDER BY revision",
        )
        .unwrap();
    stmt.query_map([task_id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

fn content(title: &str, project: &str) -> NewStepContent {
    NewStepContent {
        title: title.to_string(),
        instruction: format!("执行：{title}"),
        project: project.to_string(),
        agent_id: None,
        provider: None,
        model: None,
        session_from: None,
    }
}

/// 建一个勾着「自动执行」的全托管任务、出两步方案但不巡检（步骤都还排队着），任务「进行中」。
async fn queued_task(h: &Harness) -> Task {
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    task
}

/// 追加：默认接在最后——依赖当前所有「后面没有别的步骤依赖它」的步骤；编号 N+1；
/// 记一版修订（actor 记 user），时间线写明追加了什么；全托管的任务不回「方案待确认」。
#[tokio::test]
async fn appending_steps_lands_them_last_depending_on_the_leaves() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let before = h.steps(&task.id);
    let revisions_before = revisions_of(&h, &task.id).len();

    let landed = h
        .svc
        .append_step(&task.id, &content("收尾文档", PROJECT_A), None)
        .await
        .unwrap();
    assert_eq!(landed.status, StepStatus::Queued);
    assert_eq!(landed.position, 3, "接在最后");
    assert_eq!(
        landed.depends_on,
        vec![before[1].id.clone()],
        "s1 有 s2 依赖着（不是叶子）：只依赖 s2"
    );
    assert_eq!(landed.batch_no, 1);
    let after = h.steps(&task.id);
    assert_eq!(
        after.iter().map(|s| s.position).collect::<Vec<_>>(),
        vec![1, 2, 3],
        "编号连续 1 … N"
    );
    // 追加完服务端立刻巡检，把没有依赖的 s1 开跑了（全托管）：那是引擎的事，不是这次
    // 调整写的；只看没动过的内容字段。s2 还在等 s1，整行原样。
    assert_eq!(after[0].id, before[0].id);
    assert_eq!(after[0].title, before[0].title);
    assert_eq!(after[0].instruction, before[0].instruction);
    assert_eq!(after[0].status, StepStatus::Running, "巡检把 s1 开跑");
    assert_eq!(after[1], before[1], "没动的行原样");
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "不回「待确认」"
    );

    // 修订：多一版，actor 是 user、来源 append；时间线写明。
    let revisions = revisions_of(&h, &task.id);
    assert_eq!(revisions.len(), revisions_before + 1, "追加记一版修订");
    assert_eq!(
        revisions.last().unwrap(),
        &(
            revisions_before as i64 + 1,
            "append".into(),
            "user".into(),
            "追加 1 步「收尾文档」".into()
        )
    );
    assert!(h.has_kind("plan_revision"));
    assert!(h.has_event("追加了步骤 3「收尾文档」"));

    // 指定接在某一步后面：只依赖那一步。
    let anchored = h
        .svc
        .append_step(
            &task.id,
            &content("代码评审", PROJECT_A),
            Some(vec![before[0].id.clone()]),
        )
        .await
        .unwrap();
    assert_eq!(anchored.position, 4);
    assert_eq!(anchored.depends_on, vec![before[0].id.clone()]);
    assert_eq!(revisions_of(&h, &task.id).len(), revisions_before + 2);
}

/// 追加的步骤依赖一满足就自动开跑（全托管的任务调整后不回「方案待确认」，巡检照常推进）。
#[tokio::test]
async fn an_appended_step_starts_once_its_dependencies_finish() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);

    let s1 = h.step(&task.id, "写接口");
    h.svc
        .append_step(
            &task.id,
            &content("写测试", PROJECT_A),
            Some(vec![s1.id.clone()]),
        )
        .await
        .unwrap();
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Queued);

    let key = h.step_key(&s1).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Running,
        "依赖一满足就自动开跑，不用再点「开始执行」"
    );
}

/// 插入：接在某一步后面、和别的步骤并行（只依赖那一步）；后面的顺延一位，编号连续。
#[tokio::test]
async fn inserting_a_step_puts_it_right_after_the_anchor() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let s1 = h.step(&task.id, "写接口");

    let landed = h
        .svc
        .insert_step(&task.id, &s1.id, &content("代码评审", PROJECT_B))
        .await
        .unwrap();
    assert_eq!(landed.position, 2, "插在 s1 后面");
    assert_eq!(landed.depends_on, vec![s1.id.clone()]);
    assert_eq!(landed.project_path, PROJECT_B);
    let after = h.steps(&task.id);
    assert_eq!(
        after.iter().map(|s| s.position).collect::<Vec<_>>(),
        vec![1, 2, 3],
        "原来的 s2 顺延一位"
    );
    assert_eq!(after[2].title, "写测试");
    assert_eq!(
        after[2].depends_on,
        vec![s1.id.clone()],
        "别的步骤的依赖不动"
    );
    assert!(h.has_event("插入了步骤 2「代码评审」（接在第 1 步后面）"));
    assert_eq!(
        revisions_of(&h, &task.id).last().unwrap().1,
        "insert",
        "修订的来源是 insert"
    );
    // 接在哪一步后面的那一步不在了：说人话。
    h.svc
        .insert_step(&task.id, "no-such-step", &content("又一个", PROJECT_A))
        .await
        .unwrap_err();
}

/// 编辑：原地改这一行（id、编号都不变）；没给的字段不改，给 null 的改回默认 / 清掉。
#[tokio::test]
async fn updating_a_step_edits_the_row_in_place() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let before = h.step(&task.id, "写测试");
    let landed = h
        .svc
        .update_step(
            &before.id,
            StepEditPatch {
                title: Some("接口测试".into()),
                instruction: Some("只写接口的测试".into()),
                project: Some(PROJECT_B.into()),
                depends_on: Some(vec![h.step(&task.id, "写接口").id]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(landed.id, before.id, "原地改：id 不变");
    assert_eq!(landed.position, before.position, "编号不动");
    assert_eq!(landed.title, "接口测试");
    assert_eq!(landed.instruction, "只写接口的测试");
    assert_eq!(landed.project_path, PROJECT_B);
    assert_eq!(landed.status, before.status);
    assert_eq!(
        revisions_of(&h, &task.id).last().unwrap().1,
        "edit",
        "修订的来源是 edit"
    );
    assert!(h.has_event("改了步骤 2「接口测试」"));
    // agent 给 null = 改回任务默认执行者；provider / model 给 null = 清掉。
    // 先在行上指一个执行者 / 模型（直接用档案库的整行写，别拿改过的旧行覆盖回去）。
    let mut pointed = h.step(&task.id, "接口测试");
    pointed.agent_id = Some("other-agent".into());
    pointed.provider = Some("provider-y".into());
    pointed.model = Some("model-y".into());
    h.store.update_step(&pointed).unwrap();
    let cleared = h
        .svc
        .update_step(
            &before.id,
            StepEditPatch {
                agent_id: Some(None),
                provider: Some(None),
                model: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(cleared.agent_id, None, "改回默认执行者");
    assert_eq!(cleared.provider, None, "模型清掉");
    assert_eq!(cleared.model, None);
    // 没给的字段（标题）保持上一次改过的样子。
    assert_eq!(cleared.title, "接口测试");
}

/// 挪动：上移 / 下移各挪一格，to 挪到某一步后面；每次之后编号连续 1 … N。
///
/// 方案是链式的（每步依赖前一步）：巡检只够得着链头的写接口，别的都还在排队，
/// 挪动守卫（没开跑的才许挪）碰不到它们。
#[tokio::test]
async fn moving_steps_reorders_and_renumbers() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &["s2"]),
            ("s4", "写手册", PROJECT_B, &["s3"]),
        ]),
    )
    .await;
    let titles = |h: &Harness| {
        h.steps(&task.id)
            .iter()
            .map(|s| (s.position, s.title.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        titles(&h),
        vec![
            (1, "写接口".into()),
            (2, "写测试".into()),
            (3, "写文档".into()),
            (4, "写手册".into()),
        ]
    );

    // 下移一格。
    let moved = h
        .svc
        .move_step(&h.step(&task.id, "写测试").id, MoveDirection::Down)
        .await
        .unwrap();
    assert_eq!(moved.position, 3);
    assert_eq!(
        titles(&h),
        vec![
            (1, "写接口".into()),
            (2, "写文档".into()),
            (3, "写测试".into()),
            (4, "写手册".into()),
        ],
        "编号连续，换位的补上"
    );
    assert_eq!(
        revisions_of(&h, &task.id).last().unwrap().1,
        "move",
        "修订的来源是 move"
    );
    assert!(h.has_event("把步骤 2「写测试」挪到第 3 位"));

    // 上移一格（回到原位）。
    let moved = h.svc.move_step(&moved.id, MoveDirection::Up).await.unwrap();
    assert_eq!(moved.position, 2);
    assert_eq!(
        titles(&h),
        vec![
            (1, "写接口".into()),
            (2, "写测试".into()),
            (3, "写文档".into()),
            (4, "写手册".into()),
        ]
    );

    // 挪到某一步后面（跨过两步）。链头的写接口已经开跑，动的是还在排队的写手册。
    let anchor = h.step(&task.id, "写接口");
    let moved = h
        .svc
        .move_step(
            &h.step(&task.id, "写手册").id,
            MoveDirection::To(anchor.id.clone()),
        )
        .await
        .unwrap();
    assert_eq!(moved.position, 2);
    assert_eq!(
        titles(&h),
        vec![
            (1, "写接口".into()),
            (2, "写手册".into()),
            (3, "写测试".into()),
            (4, "写文档".into()),
        ]
    );
    // 挪动不改依赖。
    assert_eq!(
        moved.depends_on,
        vec![h.step(&task.id, "写文档").id],
        "依赖还是原来那一步"
    );
    assert_eq!(
        h.step(&task.id, "写测试").depends_on,
        vec![anchor.id.clone()],
        "依赖还是原来那一步（按 id 记，不随编号走）"
    );
    assert!(h
        .svc
        .move_step(&moved.id, MoveDirection::To(moved.id.clone()))
        .await
        .unwrap_err()
        .contains("不能挪到它自己后面"));
}

/// 删除：原来依赖它的步骤改成依赖「它自己的依赖」，时间线写明；编号连续；修订的来源是 remove。
#[tokio::test]
async fn removing_a_step_lifts_its_dependents_to_its_own_dependencies() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &["s2"]),
        ]),
    )
    .await;
    let s1 = h.step(&task.id, "写接口");
    let s2 = h.step(&task.id, "写测试");

    let removed = h.svc.remove_step(&s2.id).await.unwrap();
    assert_eq!(removed.id, s2.id);
    assert_eq!(
        h.steps(&task.id)
            .iter()
            .map(|s| (s.position, s.title.clone()))
            .collect::<Vec<_>>(),
        vec![(1, "写接口".into()), (2, "写文档".into())],
        "删掉一位后面的补上空位，编号连续"
    );
    let doc = h.step(&task.id, "写文档");
    assert_eq!(
        doc.depends_on,
        vec![s1.id.clone()],
        "下游的依赖上提到被删步骤自己的依赖"
    );
    assert_eq!(
        revisions_of(&h, &task.id).last().unwrap(),
        &(
            2,
            "remove".into(),
            "user".into(),
            "移除 1 步「写测试」".into()
        ),
        "修订的来源是 remove（初次出方案是第 1 版，这次是第 2 版）"
    );
    assert!(h.has_event("移除了步骤 2「写测试」"));
    assert!(
        h.has_event("原来依赖它的步骤 3「写文档」改为依赖步骤 1「写接口」"),
        "时间线写明依赖上提"
    );
    // 没有人依赖它时，时间线只有前半句。
    h.svc.remove_step(&doc.id).await.unwrap();
    assert!(h.has_event("移除了步骤 2「写文档」"));
}

/// 直接调整的守卫：任务已完成 / 已取消 / 在「分派中」/ 在「方案待确认」/ 还没有方案时都进不去。
#[tokio::test]
async fn edits_are_refused_when_the_task_is_not_adjustable() {
    // 分派中：建好之后主智能体正在出方案（那一轮挂着没人答，任务一直「分派中」）。
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    let refusal = h
        .svc
        .append_step(&task.id, &content("插不进", PROJECT_A), None)
        .await
        .unwrap_err();
    assert!(refusal.contains("主智能体正在"), "{refusal}");
    // 没有方案（在会话里发起、还没交方案）也进不去。
    let mut req = request(Tier::FullAuto);
    req.goal = "另一个目标".into();
    let orphan = h
        .svc
        .start_task_from_conversation(req, "帮我做点事", None)
        .await
        .unwrap();
    let refusal = h
        .svc
        .append_step(&orphan.id, &content("插不进", PROJECT_A), None)
        .await
        .unwrap_err();
    assert!(refusal.contains("还没有方案"), "{refusal}");

    // 方案待确认。
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    let step = h.steps(&task.id)[0].clone();
    for refusal in [
        h.svc
            .append_step(&task.id, &content("插不进", PROJECT_A), None)
            .await
            .unwrap_err(),
        h.svc
            .update_step(&step.id, StepEditPatch::default())
            .await
            .unwrap_err(),
        h.svc
            .move_step(&step.id, MoveDirection::Down)
            .await
            .unwrap_err(),
        h.svc.remove_step(&step.id).await.unwrap_err(),
    ] {
        assert!(refusal.contains("等人确认"), "{refusal}");
    }

    // 已完成：那是「安排下一批」的事。
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    let refusal = h.svc.remove_step(&step.id).await.unwrap_err();
    assert!(refusal.contains("任务已完成"), "{refusal}");

    // 已取消：另外建一个还在「进行中」的任务取消掉（已完成的本来就取消不了）。
    let task = queued_task(&h).await;
    h.svc.cancel_task(&task.id).await.unwrap();
    let refusal = h
        .svc
        .remove_step(&h.steps(&task.id)[0].id)
        .await
        .unwrap_err();
    assert!(refusal.contains("任务已取消"), "{refusal}");
}

/// 守卫：执行中、已完成这些已经开跑 / 结束的步骤不能编辑、挪动、删除。
#[tokio::test]
async fn steps_that_already_started_cannot_be_edited_moved_or_removed() {
    let h = Harness::new();
    let (_task, step, _key) = h.start_single(Tier::FullAuto).await;
    assert_eq!(step.status, StepStatus::Running);
    for refusal in [
        h.svc
            .update_step(
                &step.id,
                StepEditPatch {
                    title: Some("改名".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err(),
        h.svc
            .move_step(&step.id, MoveDirection::Up)
            .await
            .unwrap_err(),
        h.svc.remove_step(&step.id).await.unwrap_err(),
    ] {
        assert!(
            refusal.contains("已经在做") || refusal.contains("执行中"),
            "{refusal}"
        );
    }
    // 已完成的同样不行。
    let key = h.step_key(&step).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    let refusal = h
        .svc
        .update_step(&step.id, StepEditPatch::default())
        .await
        .unwrap_err();
    assert!(refusal.contains("已完成"), "{refusal}");
}

/// 校验不通过时什么都不落库：依赖成环、依赖的步骤不存在、项目目录不存在。
#[tokio::test]
async fn invalid_edits_are_refused_and_nothing_lands() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let s1 = h.step(&task.id, "写接口");
    let s2 = h.step(&task.id, "写测试");
    let revisions_before = revisions_of(&h, &task.id).len();
    let before = h.steps(&task.id);

    // 依赖成环：s1 → s2 → s1。
    let refusal = h
        .svc
        .update_step(
            &s1.id,
            StepEditPatch {
                depends_on: Some(vec![s2.id.clone()]),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(refusal.contains("循环"), "{refusal}");
    // 依赖的步骤不存在。
    let refusal = h
        .svc
        .update_step(
            &s1.id,
            StepEditPatch {
                depends_on: Some(vec!["ghost-step".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(refusal.contains("不存在"), "{refusal}");
    // 项目目录不存在。
    let refusal = h
        .svc
        .append_step(&task.id, &content("没地方做", "D:/nope/nowhere"), None)
        .await
        .unwrap_err();
    assert!(refusal.contains("不是本机存在的目录"), "{refusal}");
    // 标题 / 指令空着不行。
    let refusal = h
        .svc
        .append_step(&task.id, &content("  ", PROJECT_A), None)
        .await
        .unwrap_err();
    assert!(refusal.contains("标题"), "{refusal}");
    // 都没落库：步骤、修订都还是原来的样子。
    assert_eq!(h.steps(&task.id), before, "什么都没写");
    assert_eq!(revisions_of(&h, &task.id).len(), revisions_before);
    assert!(!h.has_kind("plan_revision"));
}

/// 人工审核的任务直接调整之后照旧回「方案待确认」、清掉「方案确认过没有」；人点了
/// 「开始执行」新步骤才开始（02 第 4 节的规则表）。
#[tokio::test]
async fn manual_review_edits_go_back_to_awaiting_confirmation() {
    let h = Harness::new();
    let mut req = request(Tier::ManualReview);
    req.auto_run = false;
    let task = h.create_with(req).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);

    let s1 = h.step(&task.id, "写接口");
    let appended = h
        .svc
        .append_step(
            &task.id,
            &content("写测试", PROJECT_A),
            Some(vec![s1.id.clone()]),
        )
        .await
        .unwrap();
    assert_eq!(appended.status, StepStatus::Queued);
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "人工审核：回「方案待确认」"
    );
    assert!(!h.task(&task.id).plan_confirmed, "等确认：清掉确认标记");
    assert!(h.has_event("方案已调整，其中 1 步还没开始，确认后才会开始执行"));
    // 巡检不推进它。
    h.tick().await;
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Queued);
    // 人点了「开始执行」，依赖满足后照常开跑。
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Queued,
        "等 s1"
    );
    let key = h.step_key(&s1).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Running);
}

/// 分步指定、方案已确认过的任务直接调整之后**不**回「方案待确认」（E30 更正，用户 2026-12-19
/// 否了「任何调整都再确认」——只改 / 只加一步也该自动排进去）：新步骤没选执行者就用任务的
/// 默认执行者和模型，落地就接着跑；要换人的在它开跑前从卡上换（`can_switch_executor`）。
#[tokio::test]
async fn per_step_tasks_run_on_after_a_direct_edit_with_the_default_executor() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.executor_mode = ExecutorMode::PerStep;
    req.auto_run = false;
    req.executor_provider = Some("provider-x".to_string());
    req.executor_model = Some("model-x".to_string());
    let task = h.create_with(req).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert!(h.task(&task.id).plan_confirmed);

    // 追加一步：没选执行者、没选模型（默认接在最后一步后面，等 s1 做完）。
    let appended = h
        .svc
        .append_step(&task.id, &content("写测试", PROJECT_A), None)
        .await
        .unwrap();
    assert_eq!(appended.status, StepStatus::Queued);
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "方案确认过：不回「方案待确认」"
    );
    assert!(h.task(&task.id).plan_confirmed, "确认标记不动");
    assert!(
        !h.has_event("方案已调整，其中"),
        "不再等确认：调整落地就接着跑"
    );

    // s1 做完（复核是分派者的第 2 次调用）：新步骤自动排进去——没选执行者 → 任务的默认执行者；
    // 模型用任务定格的那副。
    let k1 = h.step_key(&h.step(&task.id, "写接口")).await;
    h.push(
        &k1,
        vec![text_event("写完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Running,
        "新步骤自动排进去"
    );
    let sent = h.executor_sends().last().cloned().expect("新步骤的指令");
    assert_eq!(sent.agent_id, EXECUTOR, "没选执行者：用任务默认");
    assert_eq!(sent.provider.as_deref(), Some("provider-x"));
    assert_eq!(sent.model.as_deref(), Some("model-x"));
    h.settle().await;
}

/// 暂缓 / 取消暂缓（02 第 5 条，E39 / E47）：状态 `paused` ↔ `queued`，时间线各记一条
/// （`step_paused` / `step_released`）；没动方案，不记修订。
#[tokio::test]
async fn holding_a_step_pauses_it_and_releasing_puts_it_back() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let s2 = h.step(&task.id, "写测试");
    let revisions_before = revisions_of(&h, &task.id).len();

    let paused = h.svc.hold_step(&s2.id).await.unwrap();
    assert_eq!(paused.status, StepStatus::Paused);
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Paused);
    assert_eq!(
        revisions_of(&h, &task.id).len(),
        revisions_before,
        "没动方案：不记修订"
    );
    assert!(h.has_kind("step_paused"));
    assert!(h.has_event("暂缓了步骤 2「写测试」"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "还在「进行中」"
    );

    // 已经暂缓的再暂缓、还没暂缓的取消暂缓：说人话。
    let refusal = h.svc.hold_step(&s2.id).await.unwrap_err();
    assert!(refusal.contains("已经暂缓"), "{refusal}");
    let released = h.svc.release_step(&s2.id).await.unwrap();
    assert_eq!(released.status, StepStatus::Queued, "回到排队中");
    assert!(h.has_kind("step_released"));
    assert!(h.has_event("步骤 2「写测试」取消暂缓，回到排队中"));
    let refusal = h.svc.release_step(&s2.id).await.unwrap_err();
    assert!(refusal.contains("还没暂缓"), "{refusal}");
}

/// 巡检对已暂缓的不开跑；依赖它的照常等；取消暂缓后回到排队里并照常开跑。
#[tokio::test]
async fn paused_steps_do_not_start_and_dependents_wait() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &[]),
            ("s3", "写文档", PROJECT_B, &["s2"]),
        ]),
    )
    .await;
    let paused = h
        .svc
        .hold_step(&h.step(&task.id, "写测试").id)
        .await
        .unwrap();
    assert_eq!(paused.status, StepStatus::Paused);

    h.tick().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Paused,
        "轮到它也不开跑"
    );
    assert_eq!(
        h.step(&task.id, "写文档").status,
        StepStatus::Queued,
        "依赖它的照常等"
    );

    // 取消暂缓：落库那一刻回到排队中，服务层随后巡检，没有别的挡着就照常开跑。
    let released = h.svc.release_step(&paused.id).await.unwrap();
    assert_eq!(released.status, StepStatus::Queued);
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Running,
        "取消暂缓后照常开跑"
    );
}

/// 一批里只剩一步已暂缓：任务不转「已完成」（02 第 5 条「批次没结束它就不算完」；
/// 现有的状态推法把它落在「需要处理」——它得等人取消暂缓才可能再动）。
#[tokio::test]
async fn a_task_with_only_a_paused_step_left_is_not_done() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    h.tick().await;
    // s2 还在等 s1：先把它暂缓了。
    h.svc
        .hold_step(&h.step(&task.id, "写测试").id)
        .await
        .unwrap();

    let s1 = h.step(&task.id, "写接口");
    let key = h.step_key(&s1).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Paused,
        "s1 做完它也不开跑"
    );
    assert_ne!(
        h.task(&task.id).status,
        TaskStatus::Done,
        "已暂缓算「没结束」，任务不转「已完成」"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    // 已完成的步骤不能暂缓（任务还在「需要处理」，先过任务那道守卫，再拦步骤）。
    let refusal = h.svc.hold_step(&s1.id).await.unwrap_err();
    assert!(refusal.contains("已完成"), "{refusal}");
}

/// 已暂缓的照旧能编辑、挪动、删除（contract.md 第 3 节）；删除时下游的依赖照旧上提。
#[tokio::test]
async fn a_paused_step_can_still_be_edited_moved_and_removed() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &["s2"]),
        ]),
    )
    .await;
    h.svc
        .hold_step(&h.step(&task.id, "写测试").id)
        .await
        .unwrap();

    let edited = h
        .svc
        .update_step(
            &h.step(&task.id, "写测试").id,
            StepEditPatch {
                title: Some("改写测试".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(edited.title, "改写测试");
    assert_eq!(edited.status, StepStatus::Paused, "编辑不动暂缓状态");

    let moved = h
        .svc
        .move_step(&edited.id, MoveDirection::Down)
        .await
        .unwrap();
    assert_eq!(moved.status, StepStatus::Paused);

    let removed = h.svc.remove_step(&moved.id).await.unwrap();
    assert_eq!(removed.id, moved.id);
    assert_eq!(
        h.step(&task.id, "写文档").depends_on,
        vec![h.step(&task.id, "写接口").id],
        "下游的依赖照旧上提"
    );
}

/// 守卫：执行中的不能暂缓；任务已结束时被任务那道守卫拦下。
#[tokio::test]
async fn hold_and_release_are_refused_out_of_line() {
    let h = Harness::new();
    let (_task, step, _key) = h.start_single(Tier::FullAuto).await;
    let refusal = h.svc.hold_step(&step.id).await.unwrap_err();
    assert!(refusal.contains("已经在做"), "{refusal}");
    let refusal = h.svc.release_step(&step.id).await.unwrap_err();
    assert!(refusal.contains("还没暂缓"), "{refusal}");

    let key = h.step_key(&step).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    let refusal = h.svc.hold_step(&step.id).await.unwrap_err();
    assert!(refusal.contains("任务已完成"), "{refusal}");
}

// ── 沿用会话与克隆（v0.10.3 需求10，确认45 / 49）─────────────────────────

/// 一个 Worktree 模式的任务：第 1 步已经做完、带真实会话号与树（现场摆好，不走真 git）。
async fn task_with_ran_tree_step(h: &Harness) -> Task {
    let mut req = request(Tier::FullAuto);
    req.worktree_mode = true;
    let task = h.create_with(req).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "排队的一步", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let mut done = h.step(&task.id, "写接口");
    done.status = StepStatus::Completed;
    done.session_id = Some("native-done-1".into());
    done.worktree_path = Some(format!(
        "{PROJECT_A}/.jishu-hub/worktrees/{}",
        done.worktree_branch.clone().unwrap_or_default()
    ));
    done.base_commit = Some("0123456789abcdef0123456789abcdef01234567".into());
    done.result_summary = Some("接口写好了".into());
    done.finished_at = Some(1_000);
    h.write_step(&done);
    // 第 2 步暂缓（它带着指令、依赖已满足，巡检会派它——树在假项目里备不出，会挂起等重试）。
    let mut queued = h.step(&task.id, "排队的一步");
    queued.status = StepStatus::Paused;
    h.write_step(&queued);
    task
}

/// 追加一步沿用做完那步的会话：会话号与树都抄过来；条件不满足时整句退回。
#[tokio::test]
async fn append_step_inherits_session_and_tree_from_the_ran_step() {
    let h = Harness::new();
    let task = task_with_ran_tree_step(&h).await;
    let source = h.step(&task.id, "写接口");
    assert_eq!(source.session_id.as_deref(), Some("native-done-1"));

    let mut wanted = content("接着改", PROJECT_A);
    wanted.session_from = Some(source.id.clone());
    let next = h.svc.append_step(&task.id, &wanted, None).await.unwrap();
    assert_eq!(
        next.session_id.as_deref(),
        Some("native-done-1"),
        "会话号抄被沿用那步的"
    );
    assert_eq!(next.session_from.as_deref(), Some(source.id.as_str()));
    assert_eq!(
        next.worktree_branch.as_deref(),
        source.worktree_branch.as_deref(),
        "树名也抄过来"
    );

    // 条件不满足：换了项目，退回写明差在哪。
    let mut cross = content("换个项目做", PROJECT_B);
    cross.session_from = Some(source.id.clone());
    let reason = h.svc.append_step(&task.id, &cross, None).await.unwrap_err();
    assert!(reason.contains("不是同一个项目"), "{reason}");
}

/// 编辑一步的会话一栏：改成沿用别的步骤 / 改回新会话都生效（验收 7 的落库层）。
#[tokio::test]
async fn edit_step_can_switch_session_target_and_back_to_fresh() {
    let h = Harness::new();
    let task = task_with_ran_tree_step(&h).await;
    let source = h.step(&task.id, "写接口");
    let mut wanted = content("接着改", PROJECT_A);
    wanted.session_from = Some(source.id.clone());
    let next = h.svc.append_step(&task.id, &wanted, None).await.unwrap();
    assert_eq!(next.session_from.as_deref(), Some(source.id.as_str()));
    // 依赖已满足，巡检随时会派它：先暂缓（可编辑状态），编辑不被「已经在做了」挡下。
    h.svc.hold_step(&next.id).await.unwrap();

    // 改回新会话：会话号与来源清掉，树回到默认（自己的那棵，分支名不空）。
    let cleared = h
        .svc
        .update_step(
            &next.id,
            StepEditPatch {
                session: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(cleared.session_id, None);
    assert_eq!(cleared.session_from, None);
    assert_ne!(
        cleared.worktree_branch, source.worktree_branch,
        "树名回到默认自己的那棵，不再跟着来源"
    );
    assert!(
        cleared.worktree_branch.is_some(),
        "Worktree 模式的步骤默认还是有自己的树"
    );

    // 再改成沿用：会话号与来源写上，树跟着来源。
    let switched = h
        .svc
        .update_step(
            &next.id,
            StepEditPatch {
                session: Some(Some(source.id.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(switched.session_id.as_deref(), Some("native-done-1"));
    assert_eq!(switched.session_from.as_deref(), Some(source.id.as_str()));
    assert_eq!(
        switched.worktree_branch.as_deref(),
        source.worktree_branch.as_deref()
    );
    h.svc.release_step(&next.id).await.unwrap();
}

/// 「从这一步克隆出一步」（确认49 / 验收 10）：四样带过来、标题加「（续）」、指令空。
#[tokio::test]
async fn clone_step_carries_project_executor_tree_and_session_with_blank_instruction() {
    let h = Harness::new();
    let task = task_with_ran_tree_step(&h).await;
    let source = h.step(&task.id, "写接口");

    let cloned = h.svc.clone_step(&source.id).await.unwrap();
    assert_eq!(
        cloned.title,
        format!("{}（续）", source.title),
        "标题加「（续）」"
    );
    assert_eq!(cloned.instruction, "", "指令空着等写");
    assert_eq!(cloned.project_path, source.project_path, "项目带过来");
    assert_eq!(cloned.agent_id, source.agent_id, "执行者带过来");
    assert_eq!(
        cloned.session_id.as_deref(),
        source.session_id.as_deref(),
        "会话带过来"
    );
    assert_eq!(cloned.session_from.as_deref(), Some(source.id.as_str()));
    assert_eq!(
        cloned.worktree_branch.as_deref(),
        source.worktree_branch.as_deref(),
        "工作树带过来"
    );
    // 依赖接在最后：当前「后面没有别的步骤依赖它」的叶子（第 2 步）。
    let leaf = h.step(&task.id, "排队的一步");
    assert_eq!(cloned.depends_on, vec![leaf.id.clone()]);

    // 来源没有会话（排队中的新步骤）时克隆被挡下：没什么可带的。
    let queued = h
        .svc
        .append_step(&task.id, &content("排队的一步", PROJECT_A), None)
        .await
        .unwrap();
    let reason = h.svc.clone_step(&queued.id).await.unwrap_err();
    assert!(reason.contains("还没有会话"), "{reason}");
}

/// 指令为空的步骤（克隆出来等写的）不派发：轮到它也不领租约，写上指令才跑。
#[tokio::test]
async fn a_blank_instruction_step_is_never_dispatched() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    let mut done = h.step(&task.id, "写接口");
    done.status = StepStatus::Completed;
    done.session_id = Some("native-done-1".into());
    done.result_summary = Some("接口写好了".into());
    done.finished_at = Some(1_000);
    h.write_step(&done);

    let cloned = h.svc.clone_step(&done.id).await.unwrap();
    h.tick().await;
    let after = h.step(&task.id, &cloned.title);
    assert_eq!(after.status, StepStatus::Ready, "依赖满足但不开跑");
    assert!(h.executor_sends().is_empty());
    // 写上指令之后照常开跑。
    h.svc
        .update_step(
            &cloned.id,
            StepEditPatch {
                instruction: Some("把剩下的做完".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    h.tick().await;
    let started = h.step(&task.id, &cloned.title);
    assert_eq!(started.status, StepStatus::Running);
}

/// 需求3 第 2 件（验收 3）：改依赖按步骤序号（含新加的）、方案 id、id 尾巴写都能认出
/// 对应的行——不再回「依赖的步骤不存在」（12-20 夜主智能体猜了 4 次的事）。
#[tokio::test]
async fn dependencies_can_be_written_as_positions_or_plan_ids() {
    let h = Harness::new();
    let task = queued_task(&h).await;
    let s1 = h.step(&task.id, "写接口");
    let s2 = h.step(&task.id, "写测试");
    // 序号写法：deps = ["1"]。
    let landed = h
        .svc
        .update_step(
            &s2.id,
            StepEditPatch {
                depends_on: Some(vec!["1".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(landed.depends_on, vec![s1.id.clone()], "序号落库成真实 id");
    // 方案 id 写法：deps = ["s1"]。
    let landed = h
        .svc
        .update_step(
            &s2.id,
            StepEditPatch {
                depends_on: Some(vec!["s1".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        landed.depends_on,
        vec![s1.id.clone()],
        "方案 id 落库成真实 id"
    );
    // 认不出的写法照旧退回。
    let refusal = h
        .svc
        .update_step(
            &s2.id,
            StepEditPatch {
                depends_on: Some(vec!["s99".into()]),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(refusal.contains("不存在"), "{refusal}");
}
