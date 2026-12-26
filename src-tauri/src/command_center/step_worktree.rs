//! 任务步骤的工作树（v0.10.2 需求16，02 第 2.2 节）：第一次派发前备树、任务收场 / 安排下一批时清树。
//!
//! 树的形状（E18 / E19）：放在步骤所属项目的 `.jishu-hub/worktrees/` 下，目录名和分支名同名
//! （方案落地时定下，`plan_build::plan_worktree_columns`），从任务的集成分支拉；共用的步骤
//! （`share:<组名>`）同组同项目共用一棵。git 的活儿全部复用 `git_worktree` 模块，这里只做
//! 「哪一步、哪棵树」的档案工作。和会话那一栏的树同一套规矩：脏的、没合并的不删，列出来。
//!
//! 备树在派发那一刻（`engine::run_step`）同步完成：备不成按「这一轮没发出去」处理，不在主目录里
//! 凑合跑——那正是这一条要堵的事。

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use super::engine;
use super::model::*;
use super::CommandCenterService;

/// 建 / 删一棵树的期限，同会话那一栏（`commands::git_worktree` 用的同一个数）。
const TREE_TIMEOUT: Duration = Duration::from_secs(600);

/// v0.10.3 需求32：删除审计 → 任务时间线。`safe_delete` 的观察者只有一座，接入层建服务之后装上：
/// 任务内发起的删除（收场清树）每条一个事件。观察者在阻塞线程池上跑、任务层不起异步任务，所以这里只往
/// 服务的队列里放，巡检每轮取走写时间线（`tick_inner` 第 0 步）。不是任务内的删除（用户点的、脚本）没有
/// 任务号，`record_safe_delete` 自己跳过。
pub fn install_safe_delete_bridge(service: &Arc<CommandCenterService>) {
    let queue = service.safe_delete_queue.clone();
    crate::safe_delete::set_observer(Arc::new(move |record: &crate::safe_delete::AuditRecord| {
        queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(record.clone());
    }));
}

/// 给一步准备树（第一次派发前）。任务的 Worktree 模式没开、这一步不要树（方案里标了不用）、
/// 或树已经备好（重派、恢复、重试都走到这里）→ 原样返回。返回带上了路径的步骤行；备不成报错，
/// 调用方按「这一轮没发出去」处理。
pub(super) async fn ensure_step_tree(
    svc: &CommandCenterService,
    step: &Step,
    task: &Task,
) -> Result<Step, String> {
    if !task.worktree_mode || step.worktree_branch.is_none() || step.worktree_path.is_some() {
        return Ok(step.clone());
    }
    let project = std::path::PathBuf::from(&step.project_path);
    // 集成分支：任务上记着的那条；没有（建任务时读不到）就读主检出此刻的分支补上，补不上用 HEAD。
    let mut integration = task
        .integration_branch
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string);
    if integration.is_none() {
        integration = crate::git_worktree::current_branch(&project)
            .await?
            .filter(|b| !b.trim().is_empty());
        if let Some(branch) = &integration {
            let task_id = task.id.clone();
            let branch = branch.clone();
            let _ = svc
                .db(move |s| s.set_task_integration_branch_if_empty(&task_id, &branch))
                .await;
        }
    }
    let base = integration.clone().unwrap_or_else(|| "HEAD".to_string());
    let name = step.worktree_branch.clone().unwrap_or_default();
    // 共用组：同组同项目的兄弟步骤备好了就直接用它的树（一棵树同一时刻只归一个执行者，由步骤的
    // 依赖与并行上限保证——同组的步骤本来就该先后做同一处改动）。
    let shared = step.worktree_group.is_some();
    if shared {
        let task_id = task.id.clone();
        let group = step.worktree_group.clone().unwrap_or_default();
        let project_key = normalize_path(&step.project_path);
        let siblings = svc
            .db(move |s| s.list_steps(&task_id))
            .await
            .unwrap_or_default();
        if let Some((path, base_commit)) = siblings
            .iter()
            .filter(|s| {
                s.id != step.id
                    && s.worktree_group.as_deref() == Some(group.as_str())
                    && normalize_path(&s.project_path) == project_key
            })
            .find_map(|s| {
                s.worktree_path
                    .as_deref()
                    .map(|p| (p.to_string(), s.base_commit.clone()))
            })
        {
            let for_store = path.clone();
            let commit_for_store = base_commit.clone();
            let step_id = step.id.clone();
            let written = svc
                .db(move |s| s.set_step_worktree(&step_id, &for_store, commit_for_store.as_deref()))
                .await
                .unwrap_or(false);
            if written {
                return Ok(with_path(step, &path, base_commit));
            }
        }
    }
    // 自己那棵：目录在就复用，不在就从集成分支拉（分支在而目录不在时检出既有分支——上一轮留下的提交还在）。
    let _ = crate::git_worktree::ensure_excluded(&project).await;
    let added = crate::git_worktree::add_named(
        &project,
        &name,
        &base,
        TREE_TIMEOUT,
        crate::git_worktree::ADD_TIMED_OUT,
    )
    .await?;
    let base_commit = crate::git_worktree::head_commit(Path::new(&added.path))
        .await
        .ok();
    let path = added.path.clone();
    let for_store = path.clone();
    let commit_for_store = base_commit.clone();
    let step_id = step.id.clone();
    let written = svc
        .db(move |s| s.set_step_worktree(&step_id, &for_store, commit_for_store.as_deref()))
        .await
        .unwrap_or(false);
    if !written {
        // 这一步的树已经被别的轮写上了（并发的另一轮先到）：按库里的为准重读一遍。
        let again = step.id.clone();
        return Ok(svc
            .db(move |s| s.get_step(&again))
            .await
            .unwrap_or_else(|_| step.clone()));
    }
    // 时间线说一声这一步在哪儿干（界面的小标、主智能体的「看一步」都读得到）。
    let now = svc.now();
    let event = engine::step_event(
        step,
        "step_worktree_ready",
        format!(
            "{}在工作树 {}（分支 {}，自 {}）里执行",
            step.label(),
            added.path,
            name,
            integration.as_deref().unwrap_or("当前提交")
        ),
        now,
    );
    let _ = svc.push_event(event).await;
    Ok(with_path(step, &path, base_commit))
}

fn with_path(step: &Step, path: &str, base_commit: Option<String>) -> Step {
    let mut next = step.clone();
    next.worktree_path = Some(path.to_string());
    next.base_commit = base_commit;
    next
}

/// 两串路径指的是不是同一棵树（归一化后比：斜杠、末尾斜杠，Windows 下不分大小写）。
fn same_tree(a: &str, b: &str) -> bool {
    normalize_path(a) == normalize_path(b)
}

/// 一个任务名下要收拾的树（去重后的）：(项目路径, 树路径, 分支名, 主步 id, 主步 session)。
/// `before_batch` 给了只收这一批之前的步骤的树（安排下一批时用），没给就全部。带主步的
/// 会话号：被后面步骤沿用的树不清（v0.10.3 需求10，确认48）。
fn trees_of(
    steps: &[Step],
    before_batch: Option<u32>,
) -> Vec<(String, String, String, String, Option<String>)> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for step in steps {
        if let Some(limit) = before_batch {
            if step.batch_no >= limit {
                continue;
            }
        }
        let (Some(path), Some(branch)) = (&step.worktree_path, &step.worktree_branch) else {
            continue;
        };
        if !path.trim().is_empty() && seen.insert(path.clone()) {
            out.push((
                step.project_path.clone(),
                path.clone(),
                branch.clone(),
                step.id.clone(),
                step.session_id.clone(),
            ));
        }
    }
    out
}

/// 收拾一个任务名下已经合并、干净的工作树（02 第 2.2 节「任务完成、安排下一批」；取消的任务也走
/// 这里——没合并的树自然留着）：分支已并进集成分支、树里没有没提交的改动 → **先**叫住在树里的
/// 会话引擎退出并等到收尾（Windows 上进程把树当当前目录，git 删不掉——1.9 真机 WTM-3；停法由
/// 接入层装进来，删会话「立即停引擎」同一套）→ 删树（分支和提交留着）；别的留着，时间线里列出
/// 来是哪一棵、为什么。`before_batch` 见 [`trees_of`]。
pub(super) async fn sweep_task_worktrees(
    svc: &Arc<CommandCenterService>,
    task_id: &str,
    before_batch: Option<u32>,
    why: &str,
) {
    let wanted = task_id.to_string();
    let Ok(Some((task, steps))) = svc.db(move |s| s.get_task_with_steps(&wanted)).await else {
        return;
    };
    if !task.worktree_mode {
        return;
    }
    let integration = task
        .integration_branch
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string);
    let mut removed: Vec<String> = Vec::new();
    let mut kept: Vec<String> = Vec::new();
    for (project, path, branch, owner_id, owner_session) in trees_of(&steps, before_batch) {
        // 被后面步骤沿用的树不清（v0.10.3 需求10，确认48）：同一个会话还要在这棵树里接着干。
        // 沿用的那步抄了会话号，同会话的别的步骤就是它。
        if let Some(session) = owner_session
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(inheritor) = steps.iter().find(|other| {
                other.id != owner_id
                    && other
                        .session_id
                        .as_deref()
                        .is_some_and(|other_session| other_session.trim() == session)
            }) {
                kept.push(format!(
                    "{branch}：{}沿用了这个会话，树不清理",
                    inheritor.label()
                ));
                continue;
            }
        }
        if !Path::new(&path).is_dir() {
            continue; // 已经不在了（人在终端里收过）：不用管。
        }
        let Some(into) = &integration else {
            kept.push(format!("{branch}：任务没有记集成分支，没有动这棵树"));
            continue;
        };
        let project_path = std::path::PathBuf::from(&project);
        let merged = crate::git_worktree::branch_merged(&project_path, &branch, into)
            .await
            .unwrap_or(false);
        if !merged {
            kept.push(format!("{branch}：还没有合并进 {into}"));
            continue;
        }
        if crate::git_worktree::is_dirty(Path::new(&path))
            .await
            .unwrap_or(true)
        {
            kept.push(format!("{branch}：树里有没提交的改动"));
            continue;
        }
        // 住在树里的会话（这一步的执行者，工作目录就是这棵树）：先收掉、等退出，再去删。
        // 停不干净就不删这棵、如实写原因——硬删也只会败在 Windows 的目录占用上。没装停法
        // （单测的假运行时）照旧直接删：那里没有真进程。
        let residents: Vec<(String, String)> = steps
            .iter()
            .filter(|s| {
                s.worktree_path
                    .as_deref()
                    .is_some_and(|p| same_tree(p, &path))
                    && s.session_id
                        .as_deref()
                        .is_some_and(|id| !id.trim().is_empty())
            })
            .map(|s| {
                (
                    engine::executor_agent(s, &task),
                    s.session_id.clone().unwrap_or_default(),
                )
            })
            .filter(|(agent, _)| !agent.trim().is_empty())
            .collect();
        if !residents.is_empty() {
            if let Some(stop) = svc.engine_stopper() {
                if let Err(e) = stop(&residents).await {
                    kept.push(format!("{branch}：树里的会话引擎还没退干净（{e}），没有删"));
                    continue;
                }
            }
        }
        // v0.10.3 需求32：删树只走 safe_delete（链接不进入、超阈值不自动删）；发起方带任务号，审计进时间线
        match crate::git_worktree::remove_as(
            &project_path,
            Path::new(&path),
            crate::safe_delete::DeleteOrigin::task(task_id, Some(owner_id.as_str()), "收场清树"),
            false,
            TREE_TIMEOUT,
            crate::git_worktree::REMOVE_TIMED_OUT,
        )
        .await
        {
            Ok(()) => removed.push(branch),
            Err(e) => kept.push(format!("{branch}：没删掉（{e}）")),
        }
    }
    if removed.is_empty() && kept.is_empty() {
        return;
    }
    let mut text = format!("{why}，收拾工作树：");
    if !removed.is_empty() {
        text.push_str(&format!(
            "已清理 {} 棵已合并的干净树（{}）",
            removed.len(),
            removed.join("、")
        ));
    }
    if !kept.is_empty() {
        if !removed.is_empty() {
            text.push_str("；");
        }
        text.push_str(&format!("留着 {} 棵（{}）", kept.len(), kept.join("；")));
    }
    let _ = svc
        .push_event(NewEvent::new(
            task_id,
            None,
            "worktrees_swept",
            text,
            None,
            svc.now(),
        ))
        .await;
}
