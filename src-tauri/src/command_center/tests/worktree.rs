//! Worktree 模式（v0.10.2 需求16 第一步）：方案里 `worktree` 字段的校验、落地定树名、
//! 派发前备树、共用组复用、重试复用同一棵树、脏树附注、任务收场清树，以及「一个步骤
//! 一个执行者」的活实例闸（双实例恢复 / 心跳过期 / 退出接管）。
//!
//! 要碰真 git 的用例自带临时仓库（没装 git 的机器上跳过），其余用例只用假发射器。

use std::path::Path;

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::prompts;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

// ── git 搭建（照 `git_worktree` 模块测试的样子） ─────────────────────────

fn git_installed() -> bool {
    std::process::Command::new("git")
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 在某个目录里跑一次 git（测试搭建用；身份只设在这个仓库上，不碰全局 git 配置）。
fn git_in(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} 失败：{}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// 带一次提交的临时仓库（主分支 main）；没装 git 的机器上整条用例跳过。
fn temp_repo() -> Option<tempfile::TempDir> {
    if !git_installed() {
        eprintln!("skip：机器上没有 git");
        return None;
    }
    let dir = tempfile::tempdir().expect("tempdir");
    git_in(dir.path(), &["init", "--quiet"]);
    git_in(dir.path(), &["symbolic-ref", "HEAD", "refs/heads/main"]);
    std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write");
    git_in(dir.path(), &["add", "a.txt"]);
    git_in(dir.path(), &["commit", "--quiet", "-m", "init"]);
    Some(dir)
}

fn repo_path(repo: &tempfile::TempDir) -> String {
    // 统一成正斜杠：这个串要嵌进方案 JSON（反斜杠会变成非法的转义），也要当路径用
    // （Windows 的 API 两样都认）。
    repo.path().to_string_lossy().replace('\\', "/")
}

/// 一份开了 Worktree 模式的建任务请求，可用项目只有这个临时仓库。
fn worktree_request(repo: &str) -> CreateTaskRequest {
    let mut req = request(Tier::FullAuto);
    req.worktree_mode = true;
    req.known_projects = vec![KnownProject {
        path: repo.to_string(),
        name: "alpha".to_string(),
    }];
    req
}

/// 方案 JSON：每项是 (id, 标题, worktree 取值, 依赖)。项目都是这个仓库。
fn wt_plan(repo: &str, steps: &[(&str, &str, &str, &[&str])]) -> String {
    let items: Vec<String> = steps
        .iter()
        .map(|(id, title, worktree, deps)| {
            let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
            format!(
                "{{\"id\": \"{id}\", \"title\": \"{title}\", \"instruction\": \"执行：{title}\", \
                 \"project\": \"{repo}\", \"depends_on\": [{}], \"worktree\": \"{worktree}\"}}",
                deps.join(",")
            )
        })
        .collect();
    format!(
        "{{\"title\": \"登录功能\", \"steps\": [{}]}}",
        items.join(", ")
    )
}

/// 任务树短号：任务 id 的前 8 个字符（uuid simple）。
fn short_of(task_id: &str) -> String {
    task_id.get(..8).unwrap_or(task_id).to_string()
}

/// 路径串统一成正斜杠再比（git 在 Windows 上两种都给）。
fn norm(path: &str) -> String {
    path.replace('\\', "/")
}

/// 建任务 → 单步独占方案 → 巡检开跑；返回（任务, 步骤, 执行者会话键）。
async fn start_in_tree(
    h: &Harness,
    repo: &str,
    steps: &[(&str, &str, &str, &[&str])],
) -> (Task, Vec<Step>) {
    let task = h.create_with(worktree_request(repo)).await;
    let landed = h.dispatch_plan(&task.id, &wt_plan(repo, steps)).await;
    h.tick().await;
    (h.task(&task.id), landed)
}

// ── 校验（1.2） ─────────────────────────────────────────────────────────

#[test]
fn plan_worktree_values_are_validated_when_the_mode_is_on() {
    let projects = Box::leak(
        vec![KnownProject {
            path: "D:/work/alpha".to_string(),
            name: "alpha".to_string(),
        }]
        .into_boxed_slice(),
    );
    let ctx = prompts::PlanContext {
        projects,
        known_agents: Box::leak(vec![EXECUTOR.to_string()].into_boxed_slice()),
        projects_locked: false,
        task_id: "t",
        steps: Box::leak(Vec::new().into_boxed_slice()),
        default_executor: Some(EXECUTOR),
        model_options: None,
    };
    let parse = |worktree: &str| {
        let text = format!(
            r#"{{"steps": [{{"id": "s1", "title": "t", "instruction": "做", "project": "D:/work/alpha", "worktree": "{worktree}"}}]}}"#
        );
        prompts::parse_plan(&text).unwrap()
    };

    // 开着模式：own / share:<组> / 空（不用）都认；没写按独占（D7 甲）。
    let plan = prompts::validate_plan(&parse("own"), &ctx, true).unwrap();
    assert!(matches!(plan[0].worktree, WorktreeUse::Own));
    let plan = prompts::validate_plan(&parse("share:ui"), &ctx, true).unwrap();
    assert_eq!(plan[0].worktree, WorktreeUse::Share("ui".to_string()));
    let plan = prompts::validate_plan(&parse(""), &ctx, true).unwrap();
    assert!(matches!(plan[0].worktree, WorktreeUse::None));
    let text = r#"{"steps": [{"id": "s1", "title": "t", "instruction": "做", "project": "D:/work/alpha"}]}"#;
    let plan = prompts::validate_plan(&prompts::parse_plan(text).unwrap(), &ctx, true).unwrap();
    assert!(matches!(plan[0].worktree, WorktreeUse::Own), "没写按独占");

    // 认不出的取值 / 组名不干净：整份退回，说清是哪一步。
    let reason = prompts::validate_plan(&parse("bogus"), &ctx, true).unwrap_err();
    assert!(reason.contains("步骤「s1」"), "{reason}");
    assert!(reason.contains("认不出"), "{reason}");
    let reason = prompts::validate_plan(&parse("share:坏 名字!"), &ctx, true).unwrap_err();
    assert!(reason.contains("步骤「s1」"), "{reason}");
    assert!(reason.contains("组名"), "{reason}");

    // 没开模式：模型写了什么都当「不用」，不是错。
    let plan = prompts::validate_plan(&parse("bogus"), &ctx, false).unwrap();
    assert!(matches!(plan[0].worktree, WorktreeUse::None));
}

// ── 落地定树名（1.2） ───────────────────────────────────────────────────

#[tokio::test]
async fn landing_a_plan_names_each_steps_tree() {
    let h = Harness::new();
    let repo = tempfile::tempdir().unwrap();
    let repo = repo_path(&repo);
    let task = h.create_with(worktree_request(&repo)).await;
    let steps = h
        .dispatch_plan(
            &task.id,
            &wt_plan(
                &repo,
                &[
                    ("s1", "独占", "own", &[]),
                    ("s2", "共用", "share:ui", &[]),
                    ("s3", "不进树", "", &[]),
                ],
            ),
        )
        .await;
    let short = short_of(&task.id);
    let by_id = |id: &str| steps.iter().find(|s| s.id.ends_with(id)).unwrap();
    let s1 = by_id("-s1");
    assert_eq!(
        s1.worktree_branch.as_deref(),
        Some(format!("{short}-s1").as_str())
    );
    assert_eq!(s1.worktree_group, None, "独占的步骤没有组");
    let s2 = by_id("-s2");
    assert_eq!(
        s2.worktree_branch.as_deref(),
        Some(format!("{short}-ui").as_str())
    );
    assert_eq!(s2.worktree_group.as_deref(), Some("ui"));
    let s3 = by_id("-s3");
    assert_eq!(s3.worktree_branch, None, "标了不用的步骤不定树");
    assert_eq!(s3.worktree_group, None);
    for step in &steps {
        assert_eq!(step.worktree_path, None, "路径第一次备树时才写");
        assert_eq!(step.lease_owner, None);
    }
}

// ── 后来追加 / 插入的步骤（用户裁决：开了模式的一律默认独占一棵） ────────

/// 追加 / 插入要写的新步骤内容（项目都是这个仓库）。
fn added_content(repo: &str, title: &str) -> crate::command_center::step_edits::NewStepContent {
    crate::command_center::step_edits::NewStepContent {
        title: title.to_string(),
        instruction: format!("执行：{title}"),
        project: repo.to_string(),
        agent_id: None,
        provider: None,
        model: None,
        session_from: None,
    }
}

/// 开了 Worktree 模式的任务里，后来追加 / 插入的步骤默认独占一棵树：树名与方案落地同一套规则
/// （步骤 id 的尾巴 u<n> 当方案 id 用、批次号按实际落的批次），路径派发前备树才写；插在共用组
/// 中间的也不并进组——界面的表单没有选「共用 / 不用」的地方，要共用走让主智能体调整方案那条路。
/// 没开模式的任务一个树的字段都没有。
#[tokio::test]
async fn appended_and_inserted_steps_default_to_their_own_tree() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let task = h.create_with(worktree_request(&repo)).await;
    // 两步共用一棵（ui 组）：插在它们中间的新步骤也不并组。
    h.dispatch_plan(
        &task.id,
        &wt_plan(
            &repo,
            &[
                ("s1", "铺样式", "share:ui", &[]),
                ("s2", "接行为", "share:ui", &[]),
            ],
        ),
    )
    .await;
    let short = short_of(&task.id);
    let s1 = h
        .steps(&task.id)
        .iter()
        .find(|s| s.id.ends_with("-s1"))
        .unwrap()
        .clone();
    // 先插入再追加：追加完服务端会巡检，把 s1 开跑，之后再插就要先打断它了。
    h.svc
        .insert_step(&task.id, &s1.id, &added_content(&repo, "中间补的"))
        .await
        .expect("插入");
    let inserted = h.step(&task.id, "中间补的");
    assert_eq!(
        inserted.worktree_branch.as_deref(),
        Some(format!("{short}-u1").as_str()),
        "插入的步骤默认独占一棵（id 尾巴当方案 id 用）"
    );
    assert_eq!(inserted.worktree_group, None, "插在共用组中间也不并组");
    assert_eq!(inserted.worktree_path, None, "路径第一次派发前备树才写");
    h.svc
        .append_step(&task.id, &added_content(&repo, "末尾补的"), None)
        .await
        .expect("追加");
    let appended = h.step(&task.id, "末尾补的");
    assert_eq!(
        appended.worktree_branch.as_deref(),
        Some(format!("{short}-u2").as_str()),
        "追加的步骤默认独占一棵，和插入的那棵不重"
    );
    assert_eq!(appended.worktree_group, None);
    assert_eq!(appended.worktree_path, None);

    // 没开模式的任务：追加 / 插入照旧一个树的字段都没有。
    let plain = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&plain.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let anchor = h.steps(&plain.id)[0].clone();
    h.svc
        .insert_step(&plain.id, &anchor.id, &added_content(PROJECT_A, "普通插入"))
        .await
        .expect("插入");
    h.svc
        .append_step(&plain.id, &added_content(PROJECT_A, "普通追加"), None)
        .await
        .expect("追加");
    for title in ["普通插入", "普通追加"] {
        let step = h.step(&plain.id, title);
        assert_eq!(step.worktree_branch, None, "{title}：没开模式不定树");
        assert_eq!(step.worktree_group, None);
        assert_eq!(step.worktree_path, None);
    }
}

/// 追加的步骤派发前照旧备树：目录在 `.jishu-hub/worktrees/` 下、时间线说了一声；这一步
/// 出错自动重试时复用同一棵树。
#[tokio::test]
async fn an_appended_step_gets_its_tree_and_retries_reuse_it() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let task = h.create_with(worktree_request(&repo)).await;
    h.dispatch_plan(&task.id, &wt_plan(&repo, &[("s1", "先干的", "own", &[])]))
        .await;
    h.svc
        .append_step(&task.id, &added_content(&repo, "补的活"), None)
        .await
        .expect("追加");
    let short = short_of(&task.id);
    let branch = format!("{short}-u1");
    // s1 先做完（复核通过），追加的那一步才轮得上。
    h.tick().await;
    let first = h.step(&task.id, "先干的");
    let key = h.step_key(&first).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    h.tick().await; // 复核过了：下一轮巡检才轮到追加的那一步
    let running = h
        .wait_step_status(&task.id, "补的活", StepStatus::Running)
        .await;
    let expected = format!("{repo}/.jishu-hub/worktrees/{branch}");
    assert_eq!(
        running.worktree_path.as_deref().map(norm).as_deref(),
        Some(expected.as_str()),
        "追加的步骤派发前备到了自己的树"
    );
    assert!(Path::new(&expected).is_dir(), "树建出来了");
    assert!(h.has_kind("step_worktree_ready"), "时间线说了声在哪儿干");
    // 出错自动重试：复用同一棵树。
    fail_turn(&h, &h.step_key(&running).await, "进程崩了");
    h.tick_now().await;
    h.wait_event("自动重试").await;
    h.clock.advance_secs(30);
    h.settle().await;
    let again = h.step(&task.id, "补的活");
    assert_eq!(again.status, StepStatus::Running, "自动重试接上了");
    assert_eq!(
        again.worktree_path.as_deref(),
        running.worktree_path.as_deref(),
        "还是同一棵树"
    );
}

/// 让主智能体调整方案（replan）新带进来的步骤：树按方案里标的定（own / share / 不用），
/// 不受「追加默认独占」影响——那条只管界面上人直接加的步骤。
#[tokio::test]
async fn replan_brought_steps_keep_the_plan_marked_trees() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let task = h.create_with(worktree_request(&repo)).await;
    h.dispatch_plan(&task.id, &wt_plan(&repo, &[("s1", "先干的", "own", &[])]))
        .await;
    h.tick().await;
    // 后台发起调整方案，等分派者答一份带 share / 不用 的新方案。
    let me = h.svc.clone();
    let (task_id, instruction) = (task.id.clone(), "再加两步".to_string());
    let replan = tokio::spawn(async move { me.replan_task(&task_id, &instruction).await });
    h.dispatcher_key(2).await;
    h.dispatcher_reply(
        2,
        &wt_plan(
            &repo,
            &[
                ("s1", "先干的", "own", &[]),
                ("s2", "共用的", "share:ui", &[]),
                ("s3", "不进树的", "", &[]),
            ],
        ),
    )
    .await;
    replan.await.expect("调整收场").expect("调整成了");
    h.settle().await;
    let short = short_of(&task.id);
    let by_tail = |tail: &str| {
        h.steps(&task.id)
            .iter()
            .find(|s| s.id.ends_with(tail))
            .unwrap()
            .clone()
    };
    assert_eq!(
        by_tail("-s2").worktree_branch.as_deref(),
        Some(format!("{short}-ui").as_str()),
        "方案里标 share 的按组定树"
    );
    assert_eq!(by_tail("-s2").worktree_group.as_deref(), Some("ui"));
    assert_eq!(by_tail("-s3").worktree_branch, None, "方案里标不用的不开树");
    assert_eq!(by_tail("-s3").worktree_group, None);
}

// ── 派发前备树（1.3） ───────────────────────────────────────────────────

#[tokio::test]
async fn first_dispatch_prepares_the_tree_and_the_prompt_goes_into_it() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "own", &[])]).await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running);
    let short = short_of(&task.id);
    let branch = format!("{short}-s1");
    let expected = format!("{repo}/.jishu-hub/worktrees/{branch}");
    assert_eq!(
        step.worktree_path.as_deref().map(norm).as_deref(),
        Some(expected.as_str()),
        "步骤记下了自己的树"
    );
    assert!(Path::new(&expected).is_dir(), "树建出来了");
    assert!(
        step.base_commit.as_deref().is_some_and(|c| c.len() == 40),
        "记下了从哪个提交拉的"
    );
    // 树真挂在任务名下：分支在仓库里、检出的就是它。
    git_in(Path::new(&repo), &["rev-parse", "--verify", &branch]);
    // 任务建的时候就读到了集成分支（主检出在 main 上）。
    assert_eq!(task.integration_branch.as_deref(), Some("main"));
    assert_eq!(h.task(&task.id).integration_branch.as_deref(), Some("main"));
    // 发给执行者的那一轮进了树，话术里写明工作地点。
    let sent = h.executor_sends()[0].clone();
    assert_eq!(sent.worktree_path.as_deref(), step.worktree_path.as_deref());
    assert!(
        norm(&sent.message).contains(&expected),
        "指令里要有树的路径"
    );
    assert!(
        sent.message.contains("工作树"),
        "指令里要说清在工作树里干活"
    );
    assert_eq!(sent.project_path, repo, "项目还是那一个（树是项目名下的）");
    // 时间线说了一声这一步在哪儿干。
    assert!(h.has_kind("step_worktree_ready"));
    assert!(h.has_event("在工作树"), "{}", h.texts().join("\n"));
}

#[tokio::test]
async fn a_step_marked_none_stays_in_the_project_directory() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "", &[])]).await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running, "不开树的步骤照常执行");
    assert_eq!(step.worktree_branch, None);
    assert_eq!(step.worktree_path, None);
    assert_eq!(
        h.executor_sends()[0].worktree_path,
        None,
        "照旧在项目目录里跑"
    );
    assert!(!h.has_kind("step_worktree_ready"));
}

/// 1.9 真机走查 WTM-1~3 全红那一条路的回归钉（主智能体经 jishu_action 工具交方案）：表单建任务
/// （Worktree 模式开着、没勾「自动执行」）→ 工具交方案 → 人点「开始执行」→ 巡检派发。方案里
/// **没写** worktree 的步骤按独占落树名（D7 甲——工具参数表明说不写 = 独占），派发前备好树、
/// 时间线说一声；明确写了 `""` 的那一步是例外，照旧在项目目录里做。真机上红的原因在话术与工具
/// 参数表（模型被教成给每一步写 ""），不在引擎——这条钉住引擎这一侧从此不退。
#[tokio::test]
async fn a_tool_handed_plan_names_and_prepares_trees_on_the_form_path() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let mut req = worktree_request(&repo);
    req.auto_run = false; // 真机那条路：建完停在「方案待确认」，人点「开始执行」
                          // 真机的表单走「一段话发进主智能体会话」（需求15 一段式）：任务停在 Pending 等主智能体交方案，
                          // 不请考卷——主智能体这才经 jishu_action 工具把方案交上来。
    let task = h
        .svc
        .create_task_with_first_message(req, Some("把命令跑完并报告退出码"))
        .await
        .expect("建任务");
    assert!(task.worktree_mode, "勾了 Worktree 模式建任务");
    assert_eq!(task.status, TaskStatus::Pending, "等主智能体交方案");
    // 工具参数的形状（1.9 真机交上来的那份）：s1 没写 worktree、s2 明确写了 ""。
    let action = crate::command_center::talk::parse_lead_tool_action(&serde_json::json!({
        "type": "plan",
        "title": "跑一条命令",
        "acceptance": "命令完整跑完",
        "steps": [
            { "id": "s1", "title": "跑命令", "instruction": "执行：跑命令", "project": repo },
            { "id": "s2", "title": "在项目目录里收尾", "instruction": "执行：收尾", "project": repo, "worktree": "" }
        ]
    }))
    .expect("动作认得出来");
    let receipt = h
        .svc
        .clone()
        .land_handed_plan_tool(
            "01a22e2e-lead-4c6d-9f10-cccccccccccc",
            &task.id,
            action,
            serde_json::json!({"tool_call_id": "call-wtm"}),
        )
        .await
        .expect("合格：当场落地");
    assert!(
        receipt.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED),
        "{receipt}"
    );
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "停在方案待确认"
    );
    let short = short_of(&task.id);
    let steps = h.steps(&task.id);
    let s1 = steps.iter().find(|s| s.id.ends_with("-s1")).unwrap();
    assert_eq!(
        s1.worktree_branch.as_deref(),
        Some(format!("{short}-s1").as_str()),
        "没写 worktree 的步骤按独占落树名"
    );
    let s2 = steps.iter().find(|s| s.id.ends_with("-s2")).unwrap();
    assert_eq!(
        s2.worktree_branch, None,
        "明确写了 \"\" 的步骤是例外，不开树"
    );

    // 人点「开始执行」→ 巡检派发：s1 的树备好、路径与时间线都在；s2 照旧在项目目录里跑。
    h.svc.start_task(&task.id).await.expect("开始执行");
    h.settle().await; // 状态先翻 Running、树在发出去之前才备——等后台的活儿做完再读
    let branch = format!("{short}-s1");
    let expected = format!("{repo}/.jishu-hub/worktrees/{branch}");
    let ready = h.step(&task.id, "跑命令");
    assert_eq!(ready.status, StepStatus::Running);
    assert_eq!(
        ready.worktree_path.as_deref().map(norm).as_deref(),
        Some(expected.as_str()),
        "派发前备好了树"
    );
    assert!(Path::new(&expected).is_dir(), "树建出来了");
    assert!(h.has_kind("step_worktree_ready"));
    let plain = h.step(&task.id, "在项目目录里收尾");
    assert_eq!(plain.status, StepStatus::Running, "不开树的步骤照常派发");
    assert_eq!(plain.worktree_path, None, "写 \"\" 的步骤没有树");
    assert_eq!(h.task(&task.id).integration_branch.as_deref(), Some("main"));
}

// ── 共用组（1.2 / 1.3） ────────────────────────────────────────────────

#[tokio::test]
async fn share_steps_reuse_one_tree_per_group() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    // 两步共用一棵（后一步依赖前一步，先后做同一处改动），第三步独占。
    let (task, steps) = start_in_tree(
        &h,
        &repo,
        &[
            ("s1", "铺样式", "share:ui", &[]),
            ("s2", "接行为", "share:ui", &["s1"]),
            ("s3", "独占", "own", &[]),
        ],
    )
    .await;
    let _ = steps;
    let s1 = h.step(&task.id, "铺样式");
    let s2 = h.step(&task.id, "接行为");
    assert_eq!(s1.status, StepStatus::Running);
    assert_eq!(s2.status, StepStatus::Queued, "依赖没完不开始");
    // 第一步做完（复核通过），第二步巡检接上：同一棵树。
    let key = h.step_key(&s1).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    h.tick().await;
    let s2 = h.step(&task.id, "接行为");
    assert_eq!(s2.status, StepStatus::Running);
    assert_eq!(
        s2.worktree_path, s1.worktree_path,
        "同组同项目的步骤复用同一棵树"
    );
    assert_eq!(s2.base_commit, s1.base_commit);
    let roots = std::fs::read_dir(Path::new(&repo).join(".jishu-hub").join("worktrees"))
        .expect("读树的目录");
    let mut names: Vec<String> = roots
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    // 共用组的一棵（组名）+ 第三步独占的一棵，仅此两棵。
    let short = short_of(&task.id);
    assert_eq!(
        names,
        vec![format!("{short}-s3"), format!("{short}-ui")],
        "同组两步共用一棵，独占的另算"
    );
}

/// 一棵树同一时刻只归一个执行者（02 第 6 条，用户 2026-12-19 晚裁决）：share 组两步**同时就绪**
/// （互不依赖、并行上限够）也只派一个——第一步占着树的时候第二步不派，等它收场（复核通过、
/// 步骤完成）才派，派的还是同一棵树。占用判定在派发之前（巡检的纯计算里），不在备树那一步。
#[tokio::test]
async fn share_group_steps_launch_one_at_a_time() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(
        &h,
        &repo,
        &[
            ("s1", "铺样式", "share:ui", &[]),
            ("s2", "接行为", "share:ui", &[]),
        ],
    )
    .await;
    let s1 = h.step(&task.id, "铺样式");
    let s2 = h.step(&task.id, "接行为");
    assert_eq!(s1.status, StepStatus::Running);
    assert_eq!(
        s2.status,
        StepStatus::Ready,
        "第一步占着树：第二步就绪了也不派（停在就绪）"
    );
    assert_eq!(h.executor_sends().len(), 1, "只有一个执行者被派出去");
    // 第一步收场（复核通过）：第二步才派，落的是同一棵树。
    let key = h.step_key(&s1).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    h.tick().await;
    let s2 = h.step(&task.id, "接行为");
    assert_eq!(s2.status, StepStatus::Running, "第一步收场后第二步才派");
    assert_eq!(s2.worktree_path, s1.worktree_path, "还是同一棵树");
    assert_eq!(h.executor_sends().len(), 2);
}

// ── 重派 / 重试复用 + 脏树附注（1.4） ──────────────────────────────────

#[tokio::test]
async fn retries_reuse_the_same_tree_and_dirty_trees_add_a_note() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "own", &[])]).await;
    let step = h.step(&task.id, "干活");
    let tree = step.worktree_path.clone().expect("树备好了");
    let key = h.step_key(&step).await;
    // 树里留了没提交的改动，这一轮又以运行时错误收场：自动重试要复用同一棵树，
    // 并且指令里写明先看一眼现场。
    std::fs::write(Path::new(&tree).join("leftover.txt"), "上一轮的\n").expect("写脏");
    fail_turn(&h, &key, "进程崩了");
    h.tick_now().await;
    // 自动重试排在 30 秒后：等那句「稍后自动重试」上了时间线再手拨时钟到点
    // （和既有出错重试的用例同一个套路——先睡上再叫醒）。
    h.wait_event("自动重试").await;
    h.clock.advance_secs(30);
    h.settle().await;
    let again = h.step(&task.id, "干活");
    assert_eq!(again.status, StepStatus::Running, "自动重试接上了");
    assert_eq!(
        again.worktree_path.as_deref(),
        Some(tree.as_str()),
        "还是同一棵树"
    );
    let sends = h.executor_sends();
    let retry_send = sends.last().expect("重试的那一轮发出去了").clone();
    assert_eq!(retry_send.worktree_path.as_deref(), Some(tree.as_str()));
    assert!(
        retry_send
            .message
            .contains("工作树里有上一次留下的没提交的改动"),
        "脏树要有附注：{}",
        retry_send.message
    );
    // 没有第二棵树。
    let roots =
        std::fs::read_dir(Path::new(&tree).parent().expect("树的目录")).expect("读树的目录");
    assert_eq!(roots.count(), 1, "重试不另建树");
}

// ── 收场清树（1.6） ─────────────────────────────────────────────────────

/// 把任务做到收场（单步方案：执行者报完、复核通过），等清树的后台任务跑完。
async fn run_to_settled(h: &Harness, task: &Task) {
    let step = h.steps(&task.id).remove(0);
    let key = h.step_key(&step).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    // 收场发生在回话的处理里；清树是再下一轮巡检第 9 步看到的——补一轮，等它跑完。
    h.tick().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "任务收场了");
}

#[tokio::test]
async fn a_settled_task_its_merged_clean_trees_are_swept() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "own", &[])]).await;
    let tree = h
        .step(&task.id, "干活")
        .worktree_path
        .clone()
        .expect("树备好了");
    let branch = h
        .step(&task.id, "干活")
        .worktree_branch
        .clone()
        .expect("有分支");
    // 分支没动过（还没有提交），天然已并进集成分支 main，树也干净 → 收场时删掉。
    run_to_settled(&h, &task).await;
    assert!(!Path::new(&tree).exists(), "树删掉了");
    git_in(Path::new(&repo), &["rev-parse", "--verify", &branch]);
    assert!(
        h.has_kind("worktrees_swept") && h.has_event("已清理 1 棵"),
        "时间线里说了收拾的结果：{}",
        h.texts().join("\n")
    );
}

/// 两批的任务两批都清（「已清过」的名单在任务重新动起来时要拿出去）：第一批收场清过一次、记下了；
/// 安排第 2 批、第 2 批也收场——这一批「已合并、干净」的树也要清掉，不留到重启。
#[tokio::test]
async fn a_two_batch_task_sweeps_after_each_batch() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "第一批", "own", &[])]).await;
    run_to_settled(&h, &task).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "第一批收场了");

    // 已完成的任务安排第 2 批（同 batches.rs 的做法：后台发起，等分派者被叫到）。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let adding = tokio::spawn(async move { me.add_batch(&task_id, "再来一批").await });
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(n, &wt_plan(&repo, &[("s1", "第二批", "own", &[])]))
        .await;
    adding.await.unwrap().unwrap();
    // 新批次停待确认（v0.10.3 集中测试 P-3）：人点「开始执行」后才接着跑。
    h.svc.start_task(&task.id).await.unwrap();

    // 新一步备好了自己的树；跑完、收场——这一批收场也要清它的树。
    h.tick().await;
    let step2 = h.step(&task.id, "第二批");
    let tree2 = step2.worktree_path.clone().expect("第二批的树备好了");
    let key = h.step_key(&step2).await;
    let review = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(review, DONE).await;
    h.tick().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "第二批也收场了");
    assert!(
        !Path::new(&tree2).exists(),
        "第二批的树也要清掉（第一批清过一次不能挡住第二批）：{tree2}"
    );
}

#[tokio::test]
async fn dirty_or_unmerged_trees_are_kept_and_listed() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    // 脏的那棵：树里留了没提交的改动 → 留着，时间线写明。
    {
        let h = Harness::new();
        let (task, _) = start_in_tree(&h, &repo, &[("s1", "脏活", "own", &[])]).await;
        let step = h.step(&task.id, "脏活");
        std::fs::write(
            Path::new(step.worktree_path.as_deref().expect("树备好了")).join("wip.txt"),
            "没收尾\n",
        )
        .expect("写脏");
        run_to_settled(&h, &task).await;
        assert!(
            Path::new(step.worktree_path.as_deref().unwrap()).exists(),
            "脏的树留着"
        );
        assert!(
            h.has_event("树里有没提交的改动"),
            "时间线写明为什么留着：{}",
            h.texts().join("\n")
        );
    }
    // 没合并的那棵：分支上有了提交、还没并回 main → 留着。
    {
        let h = Harness::new();
        let (task, _) = start_in_tree(&h, &repo, &[("s1", "没合", "own", &[])]).await;
        let step = h.step(&task.id, "没合");
        let tree = step.worktree_path.clone().expect("树备好了");
        std::fs::write(Path::new(&tree).join("b.txt"), "改动\n").expect("写");
        git_in(Path::new(&tree), &["add", "b.txt"]);
        git_in(Path::new(&tree), &["commit", "--quiet", "-m", "还没合"]);
        run_to_settled(&h, &task).await;
        assert!(Path::new(&tree).exists(), "没合并的树留着");
        assert!(
            h.has_event("还没有合并进 main"),
            "时间线写明为什么留着：{}",
            h.texts().join("\n")
        );
    }
}

/// 树里住着的进程（1.9 真机 WTM-3：任务收场后步骤会话的引擎还活着、当前目录就在树里，Windows
/// 占着目录 git 删不掉）。清一棵树之前要**先**叫住在里面的会话引擎退出、等到退了才去删——停的
/// 办法由接入层装进来（删会话「立即停引擎」同一套，`set_engine_stopper`）。这里用假运行时摆时序：
/// 一个真进程停在树里当「引擎」，停法把它收掉并等它退出；断言停法被叫到、被叫时树还在（先停后删）、
/// 退了以后树删掉了、时间线如实写「已清理」。
#[tokio::test]
async fn sweep_stops_engines_living_in_a_tree_before_removing_it() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "own", &[])]).await;
    let step = h.step(&task.id, "干活");
    let tree = step.worktree_path.clone().expect("树备好了");
    // 会话号是运行时把会话建起来、发了 SessionResolved 才落进步骤行的——「住在树里」要有号才收得到。
    let key = h.step_key(&step).await;
    let native = "01a28e81-8667-4a1c-9c3d-111111111111".to_string();
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: native.clone(),
        }],
    );
    h.tick_now().await;
    let session = h
        .step(&task.id, "干活")
        .session_id
        .clone()
        .expect("步骤的会话号记在档案里");
    assert_eq!(session, native);
    // 「引擎」：一个真进程，当前目录就在树里（Windows 上这就占住了目录）。
    let mut park = if cfg!(windows) {
        std::process::Command::new("cmd")
    } else {
        std::process::Command::new("sleep")
    };
    if cfg!(windows) {
        park.args(["/c", "ping -n 60 127.0.0.1 > nul"]);
    } else {
        park.arg("60");
    }
    let squatter = park.current_dir(&tree).spawn().expect("往树里停一个进程");
    let squatter = std::sync::Arc::new(tokio::sync::Mutex::new(Some(squatter)));
    // 停法：记录被叫的会话，确认被叫时树还在（先停、后删），把住着的进程连树收掉、等它退出。
    let stopped: std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let tree_when_called = tree.clone();
    let recorder = stopped.clone();
    h.svc
        .set_engine_stopper(std::sync::Arc::new(move |targets| {
            let recorder = recorder.clone();
            let squatter = squatter.clone();
            let tree = tree_when_called.clone();
            let targets = targets.to_vec();
            Box::pin(async move {
                {
                    let mut seen = recorder.lock().unwrap();
                    seen.extend(targets.iter().cloned());
                }
                // 先停后删：被叫到的时候目录必须还在。
                assert!(Path::new(&tree).is_dir(), "停引擎的时候树还在：{tree}");
                if let Some(mut child) = squatter.lock().await.take() {
                    let _ = crate::process_control::terminate_process_tree(child.id());
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                    while matches!(child.try_wait(), Ok(None)) {
                        if std::time::Instant::now() > deadline {
                            let _ = child.kill();
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
                Ok(())
            })
        }));
    run_to_settled(&h, &task).await;
    assert!(
        !Path::new(&tree).exists(),
        "住在里面的引擎退了以后，树删掉了：{}",
        h.texts().join("\n")
    );
    assert!(
        h.has_event("已清理 1 棵"),
        "时间线如实写收拾的结果：{}",
        h.texts().join("\n")
    );
    let seen = stopped.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "停法被叫了一次，带的是住在树里的那个会话");
    assert_eq!(seen[0].1, session, "会话号对得上：{:?}", seen);
    assert!(!seen[0].0.trim().is_empty(), "智能体号也带上了：{:?}", seen);
}

/// 引擎没在限期内退干净：树不删，如实写明原因留着（分支也留着）。
#[tokio::test]
async fn a_tree_is_kept_when_its_engine_does_not_exit_in_time() {
    let Some(repo_dir) = temp_repo() else { return };
    let repo = repo_path(&repo_dir);
    let h = Harness::new();
    let (task, _) = start_in_tree(&h, &repo, &[("s1", "干活", "own", &[])]).await;
    let step = h.step(&task.id, "干活");
    let tree = step.worktree_path.clone().expect("树备好了");
    let branch = step.worktree_branch.clone().expect("有分支");
    // 会话号落库（同上一条：住在树里的会话要有号，清树才会去收它）。
    let key = h.step_key(&step).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "01a28e81-8667-4a1c-9c3d-222222222222".to_string(),
        }],
    );
    h.tick_now().await;
    let called = std::sync::Arc::new(std::sync::Mutex::new(0usize));
    let counter = called.clone();
    h.svc
        .set_engine_stopper(std::sync::Arc::new(move |_targets| {
            let counter = counter.clone();
            Box::pin(async move {
                *counter.lock().unwrap() += 1;
                Err("会话的引擎还没退干净".to_string())
            })
        }));
    run_to_settled(&h, &task).await;
    assert!(Path::new(&tree).exists(), "引擎没退，树不删");
    assert!(
        h.has_event("还没退干净"),
        "时间线写明为什么留着：{}",
        h.texts().join("\n")
    );
    git_in(Path::new(&repo), &["rev-parse", "--verify", &branch]);
    assert_eq!(*called.lock().unwrap(), 1, "停法被叫过");
}

// ── 一个步骤一个执行者（1.5） ───────────────────────────────────────────

#[tokio::test]
async fn a_second_live_instance_holds_the_archive() {
    let h1 = Harness::new();
    let (task, step, _key) = h1.start_single(Tier::FullAuto).await;
    let first = h1.svc.instance_id().to_string();
    assert_eq!(
        h1.step(&task.id, step.title.as_str())
            .lease_owner
            .as_deref(),
        Some(first.as_str()),
        "开跑的步骤把租约记在实例名下"
    );

    // 第二个实例打开同一份档案：第一个实例的心跳还是热的 → 档案被占着，不恢复、不巡检。
    let h2 = h1.reopen();
    h2.store
        .touch_instance(&first, h2.clock.now())
        .expect("模拟第一个实例还活着");
    h2.svc.recover().await.unwrap();
    assert_eq!(
        h2.svc.archive_held_by().as_deref(),
        Some(first.as_str()),
        "占用提示挂出来了"
    );
    h2.tick().await;
    let still = h2.step(&task.id, step.title.as_str());
    assert_eq!(still.status, StepStatus::Running, "别人的步骤不动");
    assert_eq!(
        still.lease_owner.as_deref(),
        Some(first.as_str()),
        "租约还归那边的实例"
    );
    assert!(
        h2.executor_sends().is_empty(),
        "第二个实例没有把这一步再开一遍"
    );
    // 恢复的落库那一层同样认租约的主人（门是「整个档案被占」，这里是「这一步归谁管」——
    // 保活刚过、那边刚上线的窄缝里就靠它）：直接对着落库函数验一次。
    {
        let others = [first.clone()].into_iter().collect();
        let now = h2.clock.now();
        h2.svc
            .db(move |s| crate::command_center::recover::recover_in_store(s, now, &others))
            .await
            .unwrap();
        let still = h2.step(&task.id, step.title.as_str());
        assert_eq!(
            still.status,
            StepStatus::Running,
            "落库恢复也不动别人的步骤"
        );
        assert_eq!(still.lease_owner.as_deref(), Some(first.as_str()));
    }

    // 那边退出了（把自己从活实例表里删掉）：这边立刻接管。那边正在执行的步骤没了跑它的进程——
    // 标「已打断」等人，不自己重新执行（v0.10.2 需求15 批次13：启动后不自动重跑）。
    h2.store.remove_instance(&first).expect("那边退出");
    h2.svc.recover().await.unwrap();
    assert_eq!(h2.svc.archive_held_by(), None, "占用解除");
    let taken = h2.step(&task.id, step.title.as_str());
    assert_eq!(taken.status, StepStatus::Interrupted, "接管后标「已打断」");
    assert_eq!(taken.lease_owner, None, "打断时清掉旧租约");
    h2.tick().await;
    assert_eq!(
        h2.step(&task.id, step.title.as_str()).status,
        StepStatus::Interrupted,
        "巡检不重新执行"
    );
    assert!(
        h2.executor_sends().is_empty(),
        "接管后不自动把这一步再开一遍"
    );
}

#[tokio::test]
async fn a_stale_heartbeat_releases_the_archive() {
    let h1 = Harness::new();
    let (task, _step, _key) = h1.start_single(Tier::FullAuto).await;
    let first = h1.svc.instance_id().to_string();
    let h2 = h1.reopen();
    // 心跳过期（20 秒没到）：第二个实例直接接管。
    h2.store
        .touch_instance(&first, h2.clock.now() - 21_000)
        .expect("登记一个过期的心跳");
    h2.svc.recover().await.unwrap();
    assert_eq!(h2.svc.archive_held_by(), None, "过期的不算占着");
    let taken = h2.step(&task.id, "干活");
    assert_eq!(
        taken.status,
        StepStatus::Interrupted,
        "接管后标「已打断」等人，不重新排队"
    );
}

// ── 被沿用的树不清（v0.10.3 需求10，确认48 / 验收 8）──────────────────────

/// 批次方案 JSON（带 session 字段）：每项是 (id, 标题, worktree 取值, session 写法或空, 依赖)。
fn wt_inherit_plan(repo: &str, steps: &[(&str, &str, &str, Option<&str>, &[&str])]) -> String {
    let items: Vec<String> = steps
        .iter()
        .map(|(id, title, worktree, session, deps)| {
            let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
            let session_part = match session {
                Some(raw) => format!(r#", "session": {raw}"#),
                None => String::new(),
            };
            format!(
                "{{\"id\": \"{id}\", \"title\": \"{title}\", \"instruction\": \"执行：{title}\", \
                 \"project\": \"{repo}\", \"depends_on\": [{}], \"worktree\": \"{worktree}\"{session_part}}}",
                deps.join(",")
            )
        })
        .collect();
    format!(
        "{{\"title\": \"登录功能\", \"steps\": [{}]}}",
        items.join(", ")
    )
}

/// 安排下一批时，被后面步骤沿用的树不清；沿用的那步开跑时用同一棵（同名）树、会话接着跑。
#[tokio::test]
async fn a_tree_reused_by_an_inheriting_step_is_not_swept_and_the_session_continues() {
    let Some(repo) = temp_repo() else { return };
    let repo = repo_path(&repo);
    let h = Harness::new();
    let (task, landed) = start_in_tree(&h, &repo, &[("s1", "第一批", "own", &[])]).await;
    // 真实会话号落库（沿用那步要抄它）：假运行时的临时键换成 native-done-1。
    let step = h.step(&task.id, "第一批");
    let key = h.step_key(&step).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-done-1".to_string(),
        }],
    );
    h.tick().await;
    let _ = landed;
    run_to_settled(&h, &task).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "第一批收场了");
    let step1 = h.step(&task.id, "第一批");
    let tree1 = step1.worktree_path.clone().expect("第一批的树备好了");
    assert_eq!(
        step1.session_id.as_deref(),
        Some("native-done-1"),
        "真实会话号落库了"
    );
    let session1 = step1.session_id.clone().unwrap();

    // 安排第 2 批：第 2 步沿用第 1 步的会话（写 "session": 1），树照默认（独占一棵）。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let adding = tokio::spawn(async move { me.add_batch(&task_id, "接着前面的做").await });
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(
        n,
        &wt_inherit_plan(&repo, &[("s1", "接着改", "own", Some("1"), &[])]),
    )
    .await;
    adding.await.unwrap().unwrap();

    // 第 2 步落地时抄了会话号与树名（同一棵树），并记下沿用来源。
    let step2 = h.step(&task.id, "接着改");
    assert_eq!(
        step2.session_id.as_deref(),
        Some(session1.as_str()),
        "会话号抄被沿用那步的"
    );
    assert_eq!(step2.session_from.as_deref(), Some(step1.id.as_str()));
    assert_eq!(
        step2.worktree_branch.as_deref(),
        step1.worktree_branch.as_deref(),
        "树名抩被沿用那步的（同名，目录还在就直接用）"
    );

    // 新批次停待确认（v0.10.3 集中测试 P-3）：人点「开始执行」后才接着跑。
    h.svc.start_task(&task.id).await.unwrap();

    // 开跑：安排下一批时批次 1 的树已被清掉（那一刻还没有人沿用），开跑前按同名重备出一棵
    // （从集成分支拉），会话照常接着跑、第一轮接回原会话。
    h.tick().await;
    let started = h.step(&task.id, "接着改");
    assert_eq!(started.status, StepStatus::Running);
    assert_eq!(
        started.worktree_path.as_deref(),
        Some(tree1.as_str()),
        "同名树重备出来，路径一致"
    );
    until(|| h.executor_sends().len() >= 2).await;
    let sends = h.executor_sends();
    assert_eq!(
        sends.last().unwrap().session_id.as_deref(),
        Some(session1.as_str()),
        "第一轮接回原会话"
    );

    // 把第 2 步做完（任务收场），再安排第 3 批。
    let key = h.step_key(&started).await;
    let review = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(review, DONE).await;
    h.tick().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "第 2 批收场了");

    // 安排第 3 批：清树这遍，第 1 步的树被第 2 步（沿用了它的会话）占着——不清。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let adding = tokio::spawn(async move { me.add_batch(&task_id, "再来一批").await });
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(
        n,
        &wt_inherit_plan(&repo, &[("s1", "第三批", "own", None, &[])]),
    )
    .await;
    adding.await.unwrap().unwrap();
    h.tick().await;
    assert!(Path::new(&tree1).exists(), "被沿用的树不清：{tree1}");
    assert!(
        h.has_event("沿用了这个会话，树不清理"),
        "时间线写明为什么留着：{}",
        h.texts().join("\n")
    );
}
