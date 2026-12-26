//! v0.10.2 需求16 第二步：会话的 Worktree 模式（git 分支浮层最下面一栏）。
//!
//! v0.10.1 需求2 的「打开开关 = 备一棵树给下一个新对话」改成「Worktree 模式」：打开只记模式
//! （hub 侧小文件，[`crate::session_worktrees`]），**起手不建树**——对话从项目主目录里跑，建几棵、
//! 什么时候换由智能体经工具定（内置扩展 `jishu-worktree.ts`，走 hub_invoke 桥的 [`worktree_tool_action`]）。
//! 「进入」一棵树 = 本回合还在原目录，下一回合起在新树里（引擎按漂移回收重拉）。
//!
//! git 的事在 `crate::git_worktree`，会话记录的事在各家智能体的 `WorktreeSessionAdapter`；这里给前端
//! 的命令：
//! - [`git_worktree_info`]：模式开没开、这个会话此刻在哪棵树、它名下的一组树各是什么样子。不是 git
//!   项目、或这家智能体不支持会话级工作树 → `None`（界面不画这一栏，和徽标同一规则）。
//! - [`git_worktree_mode`]：新对话页上的开关——记 / 撤「下一个新对话开模式」的一次性意图，不建树。
//! - [`git_worktree_enter`]：这个会话换到那棵树里干活（下一回合起）。
//! - [`git_worktree_remove_tree`]：一行上的「清理」——删一棵；脏则拒绝；这棵树里有回合在跑则等一等。
//! - [`git_worktree_remove`]：「停用并清理」——按整组算：模式关掉、会话回主目录、干净的树删掉，
//!   脏的留着并说明。
//!
//! 闸门按树（02 第 1.4 节）：删一棵树只看「这棵树里有没有回合在跑」，别的树在跑不影响
//! （[`refuse_while_running_in_tree`]）；分支主目录那几个闸不动。工作树里有没提交的改动时不删，
//! 回 `[worktree_dirty]`，工作树原样留着。结构化错误都带稳定前缀，前端按前缀换成界面语言的说明。

use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::AppHandle;

use crate::agent::{AgentRegistry, WorktreeSession, WorktreeSessionAdapter};
use crate::chat::SessionEngineStop;
use crate::commands::git_branch::{is_git_repo, resolve_dir, SWITCH_TIMEOUT};
use crate::git_worktree::{self, GitWorktree, ADD_TIMED_OUT, REMOVE_TIMED_OUT};
use crate::AppState;

/// 浮层里那一栏要的东西。字段名跨端原样序列化（前端 `GitWorktreeInfo` 同名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeInfo {
    /// 这个会话开了 Worktree 模式（新对话：开关拨开了）。
    pub mode: bool,
    /// 当前会话正在用的工作树（「进入」记下的目的地，或会话记录指向的那棵）；在主目录 → `None`。
    pub active: Option<GitWorktree>,
    /// 这个会话名下的一组树（一行一棵）。谁在用：`main`（本会话）/ `session`（别的会话）/
    /// `free`（没人用）/ `subagent`（子代理的树，hub 只列不删）。
    pub trees: Vec<GitWorktreeTree>,
}

/// 一行一棵的树。字段名跨端原样序列化（前端 `GitWorktreeTree` 同名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeTree {
    pub path: String,
    /// 工作树所在的分支；游离 HEAD 时是 `None`。
    pub branch: Option<String>,
    pub used_by: String,
    pub dirty: bool,
}

/// 没删掉的工作树和原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeKept {
    pub path: String,
    /// 没删掉的原因：`[worktree_dirty] <路径>`，或者 git 自己的话。
    pub reason: String,
}

/// 「停用并清理」/「清理一棵」的结果：收拾完之后那一栏的样子 + 做成了什么。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeRemoveResult {
    #[serde(flatten)]
    pub info: GitWorktreeInfo,
    /// 回到主目录的会话数。
    pub released: usize,
    /// 没删掉的工作树（有改动、或被别的程序占着）。会话已经回到主目录，工作树留着。
    pub kept: Vec<GitWorktreeKept>,
}

/// 还没有会话号（或者只有临时号）= 新对话：这一栏给它的是开关，不是「在用的工作树」。
/// 空串按没有会话号算（有的调用处会传空串）。
pub(crate) fn is_new_conversation(session_id: Option<&str>) -> bool {
    session_id.is_none_or(|sid| {
        sid.trim().is_empty() || crate::agent::command_config::is_transient_session_id(sid)
    })
}

/// 这家智能体的「工作树会话」角色：智能体不存在、或者不支持会话级工作树 → 报错（不支持时带
/// `[worktree_unsupported]` 前缀）。角色借用传进来的登记表。
fn worktree_role<'a>(
    registry: &'a AgentRegistry,
    agent_id: &str,
) -> Result<&'a dyn WorktreeSessionAdapter, String> {
    registry.require_agent(agent_id)?;
    git_worktree::role_of(registry, agent_id).ok_or_else(|| {
        format!(
            "{}这家智能体不支持会话级工作树",
            git_worktree::UNSUPPORTED_PREFIX
        )
    })
}

/// 这家智能体的登记表（多留一份 Arc，角色借用它）。智能体不存在、或者不支持会话级工作树 → None。
fn worktree_registry(state: &Mutex<AppState>, agent_id: &str) -> Option<Arc<AgentRegistry>> {
    let registry = state.lock().ok()?.registry.clone();
    worktree_role(&registry, agent_id).ok()?;
    Some(registry)
}

/// 同上，但不支持时按「不支持」报（给会改东西的命令用）。
fn require_worktree_registry(
    state: &Mutex<AppState>,
    agent_id: &str,
) -> Result<Arc<AgentRegistry>, String> {
    let registry = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?
        .registry
        .clone();
    worktree_role(&registry, agent_id)?;
    Ok(registry)
}

/// 项目目录，并且确实是 git 仓库。
async fn git_project_dir(project_path: &str, not_repo: &str) -> Result<std::path::PathBuf, String> {
    let project_path = crate::project::resolve_project_root_or_default(project_path);
    let dir = resolve_dir(&project_path)?;
    if !is_git_repo(&dir).await {
        return Err(not_repo.to_string());
    }
    Ok(dir)
}

/// 这棵树现在被谁用着：本会话（`main`）/ 别的会话（`session`）/ 没人用（`free`）。
/// 「子代理」（`subagent`）在第三步列子代理树的时候才出现。
fn used_by_of(
    role: &dyn WorktreeSessionAdapter,
    project: &str,
    sid: &str,
    path: &str,
) -> &'static str {
    let users = git_worktree::sessions_using(role, project, path);
    if users.iter().any(|session| session.session_id == sid) {
        "main"
    } else if users.is_empty() {
        "free"
    } else {
        "session"
    }
}

/// 现在这一栏的样子（调用方已经确认过：是 git 项目、这家智能体支持工作树）。新对话：开关的
/// 一次性意图；已有的会话：模式标记 + 此刻在哪棵树 + 名下的一组树。
async fn worktree_info(
    app: &AppHandle,
    state: &Mutex<AppState>,
    registry: &AgentRegistry,
    agent_id: &str,
    dir: &Path,
    session_id: Option<&str>,
) -> Result<GitWorktreeInfo, String> {
    let role = git_worktree::role_of(registry, agent_id);
    let project = dir.to_string_lossy().to_string();
    if is_new_conversation(session_id) {
        let mode = crate::session_worktrees::next_session_armed(agent_id, &project);
        return Ok(GitWorktreeInfo {
            mode,
            active: None,
            trees: Vec::new(),
        });
    }
    let sid = session_id.unwrap_or_default();
    // 已有的会话：在不在工作树里先问「进入」记下的目的地、再问它自己的记录（记录指向的工作树已经
    // 不在了，这一问会顺手让它回到主目录——引擎不在跑的时候）。
    let active =
        match crate::chat::session_worktree_dir(app, state, agent_id, &project, sid, true).await {
            Some(path) => Some(git_worktree::describe(Path::new(&path)).await?),
            None => None,
        };
    let mut trees = git_worktree::trees_of_session(dir, sid).await?;
    // 现在用的这棵要是名字没带会话短号（别的名字建的那种），也归进这一组：它显然是这个会话的。
    if let Some(active) = active.as_ref() {
        if !trees
            .iter()
            .any(|tree| git_worktree::same_path(&tree.path, &active.path))
        {
            trees.push(active.clone());
        }
    }
    let mut rows = Vec::new();
    for tree in &trees {
        let dirty = git_worktree::is_dirty(Path::new(&tree.path)).await?;
        let used_by = role.map(|role| used_by_of(role, &project, sid, &tree.path));
        rows.push(GitWorktreeTree {
            path: tree.path.clone(),
            branch: tree.branch.clone(),
            used_by: used_by.unwrap_or("free").to_string(),
            dirty,
        });
    }
    // 子代理的树（第三步）：也列出来给人看——谁在用写「子代理」；hub 只列不删（清理那几个
    // 命令不会把它们带进去），浮层里也不给「进入 / 清理」。
    for tree in git_worktree::subagent_trees(dir).await? {
        let dirty = git_worktree::is_dirty(Path::new(&tree.path)).await?;
        rows.push(GitWorktreeTree {
            path: tree.path,
            branch: tree.branch,
            used_by: "subagent".to_string(),
            dirty,
        });
    }
    Ok(GitWorktreeInfo {
        mode: crate::session_worktrees::mode_on(sid),
        active,
        trees: rows,
    })
}

/// 这一栏此刻的样子。不是 git 项目、或者这家智能体不支持会话级工作树 → `None`（界面不画）。
/// `session_id` 空 / 临时号 = 新对话：看的是「开关拨开了没」；已有的会话：模式 + 此刻在哪 + 一组树。
#[tauri::command]
pub(crate) async fn git_worktree_info(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: Option<String>,
    session_id: Option<String>,
) -> Result<Option<GitWorktreeInfo>, String> {
    let Some(agent_id) = agent_id.filter(|id| !id.trim().is_empty()) else {
        return Ok(None);
    };
    let Some(registry) = worktree_registry(state.inner(), &agent_id) else {
        return Ok(None);
    };
    let project_path = crate::project::resolve_project_root_or_default(&project_path);
    let Ok(dir) = resolve_dir(&project_path) else {
        return Ok(None);
    };
    // 绝大多数项目从来没建过工作树：放工作树的目录都不存在（hub 的和子代理的都不在）。这一问
    // 徽标每次挂载都要发，走到这儿就回——不起 git、不读会话记录。（不是 git 项目时回的也是这一份
    // 答案：那一栏只画在浮层里，而浮层只有 git 项目才有。）子代理的树按 hub 根目录整个看：第二层
    // 叫什么不由我们定（在树里派的那层是那棵树的目录名），只认 `<hub>/worktrees/<仓库目录名>` 会漏。
    let subagent_root_exists = crate::agent::manifest::hub_home()
        .join("worktrees")
        .is_dir();
    if !git_worktree::managed_root(&dir).is_dir() && !subagent_root_exists {
        let mode = if is_new_conversation(session_id.as_deref()) {
            crate::session_worktrees::next_session_armed(&agent_id, &dir.to_string_lossy())
        } else {
            crate::session_worktrees::mode_on(session_id.as_deref().unwrap_or_default())
        };
        return Ok(Some(GitWorktreeInfo {
            mode,
            active: None,
            trees: Vec::new(),
        }));
    }
    let Ok(dir) = git_project_dir(&project_path, "").await else {
        return Ok(None);
    };
    worktree_info(
        &app,
        state.inner(),
        &registry,
        &agent_id,
        &dir,
        session_id.as_deref(),
    )
    .await
    .map(Some)
}

/// 开关「Worktree 模式」（只在 new 对话页上能拨）。打开**不建树**：只记「下一个新对话开模式」的
/// 一次性意图（按智能体 + 项目记在进程内），第一句话发出去的时候落到会话号下
/// （`chat::send_message` 取走）。已有的会话不能中途改模式（开始了的对话不在模式里就在主目录里；
/// 模式里换树走 `git_worktree_enter`）。
#[tauri::command]
pub(crate) async fn git_worktree_mode(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: Option<String>,
    enabled: bool,
) -> Result<GitWorktreeInfo, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;
    let project = dir.to_string_lossy().to_string();

    if is_new_conversation(session_id.as_deref()) {
        if enabled {
            crate::session_worktrees::arm_next_session(&agent_id, &project);
        } else {
            crate::session_worktrees::disarm_next_session(&agent_id, &project);
        }
    } else if enabled {
        return Err(format!(
            "{}这个对话已经开始，不能中途改成 Worktree 模式；新建对话时可以打开这个开关。",
            git_worktree::STARTED_PREFIX
        ));
    } else {
        // 已有的会话把模式关掉：不删树，只是从这一刻起不再按模式对待（「停用并清理」才删树）。
        let _ =
            crate::session_worktrees::set_mode(session_id.as_deref().unwrap_or_default(), false);
    }
    worktree_info(
        &app,
        state.inner(),
        &registry,
        &agent_id,
        &dir,
        session_id.as_deref(),
    )
    .await
}

/// 这个会话换到那棵树里干活：记下目的地（hub 侧小文件），**本回合还在原目录里跑，下一回合起
/// 命令在新树里跑**——下一次发送时按目的地算启动签名，现有的漂移回收把旧进程收掉、在新树里
/// 重拉；引擎的会话头也在那一刻改到新树。工具的回话里同样写明这一句。
#[tauri::command]
pub(crate) async fn git_worktree_enter(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: String,
    path: String,
) -> Result<GitWorktreeInfo, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;

    let tree = validate_managed_tree(&dir, &path).await?;
    crate::session_worktrees::set_tree_with_base(&session_id, Some(&tree.path), None)?;
    worktree_info(
        &app,
        state.inner(),
        &registry,
        &agent_id,
        &dir,
        Some(&session_id),
    )
    .await
}

/// 前端随命令传上来的工作树路径只认「这个项目里 hub 建的」那一种；顺手描述它（分支读不出来
/// 的工作树不算数）。
async fn validate_managed_tree(dir: &Path, path: &str) -> Result<GitWorktree, String> {
    let tree = Path::new(path);
    if !git_worktree::is_managed_under(dir, tree) || !tree.is_dir() {
        return Err(format!("这个路径（{path}）不是本项目里 hub 建的工作树。"));
    }
    git_worktree::describe(tree).await
}

/// 闸门按树（02 第 1.4 节）：这棵树里有回合在跑 → 不删它（别的树、主目录里的回合不拦这里）。
/// 「这棵树里」= 有回合在跑的会话此刻的工作目录就是它（按 [`crate::chat::session_worktree_dir`] 算，
/// 「进入」记下的目的地也算——别把人家下一回合就要搬进去的树拆了）。
async fn refuse_while_running_in_tree(
    app: &AppHandle,
    state: &Mutex<AppState>,
    project: &str,
    tree_path: &str,
) -> Result<(), String> {
    for session in crate::chat::running_turn_sessions(app) {
        let Some(where_now) = crate::chat::session_worktree_dir(
            app,
            state,
            &session.agent_id,
            project,
            &session.session_id,
            false,
        )
        .await
        else {
            continue;
        };
        if git_worktree::same_path(&where_now, tree_path) {
            return Err(format!(
                "{}这棵工作树里有会话的回合还在进行（{}），等它结束（或先停止）再清理。",
                crate::commands::git_branch::TURN_RUNNING_PREFIX,
                session.session_id
            ));
        }
    }
    Ok(())
}

/// 「删掉这些树」的编排本体（评审 C6 / P2-6 的顺序不变）：**先**把每棵都查一遍脏（脏的进
/// `kept`、引擎的退出一次都不调——先停了引擎再发现是脏的，那个会话下一句话要白冷启动一次）→
/// 叫用着**干净的那些**树的会话的引擎退出（命令层给的是 `chat::stop_session_engine`；报 Err 就
/// 整体不动，让人稍后再试）→ 改记录、删树。返回：回到主目录的会话数 + 没删掉的工作树和原因。
/// 这一段不碰 AppHandle——闸门（树里有回合在跑不动）和「这一栏的样子」的组装留在命令壳里。
/// 同上，发起方按「用户 · 工作树清理」、不带超阈值确认（用户路径的缺省；要确认的那一回由命令层带 confirm 再来）。
#[cfg(test)]
pub(crate) async fn remove_worktree_targets<Stop, StopFut>(
    dir: &Path,
    project: &str,
    role: &dyn WorktreeSessionAdapter,
    targets: &[GitWorktree],
    stop_engines: Stop,
) -> Result<(usize, Vec<GitWorktreeKept>), String>
where
    Stop: Fn(&[WorktreeSession]) -> StopFut,
    StopFut: std::future::Future<Output = Result<(), String>>,
{
    remove_worktree_targets_with(
        dir,
        project,
        role,
        targets,
        crate::safe_delete::DeleteOrigin::user("工作树清理"),
        false,
        stop_engines,
    )
    .await
}

/// [`remove_worktree_targets`] 的全参版（v0.10.3 需求32）：发起方进审计；`review_confirmed` = 用户已经在
/// 界面上确认过超阈值的那一次（没确认的树回 `[worktree_review]` 原因、不删）。
pub(crate) async fn remove_worktree_targets_with<Stop, StopFut>(
    dir: &Path,
    project: &str,
    role: &dyn WorktreeSessionAdapter,
    targets: &[GitWorktree],
    origin: crate::safe_delete::DeleteOrigin,
    review_confirmed: bool,
    stop_engines: Stop,
) -> Result<(usize, Vec<GitWorktreeKept>), String>
where
    Stop: Fn(&[WorktreeSession]) -> StopFut,
    StopFut: std::future::Future<Output = Result<(), String>>,
{
    // 有没提交的改动：这一棵不删（别的照删），先什么都别动它
    let mut clean = Vec::new();
    let mut kept = Vec::new();
    for target in targets {
        if git_worktree::is_dirty(Path::new(&target.path)).await? {
            kept.push(GitWorktreeKept {
                path: target.path.clone(),
                reason: format!("{}{}", git_worktree::DIRTY_PREFIX, target.path),
            });
        } else {
            clean.push(target.clone());
        }
    }
    // 用着这些（干净的）工作树的会话：先叫它们的引擎退出——Windows 上进程占着目录 git 删不掉，
    // 引擎还在写记录的时候也不能改它的记录。限时内没退干净就什么都不动，让人稍后再试。
    let mut bound = Vec::new();
    for target in &clean {
        bound.extend(git_worktree::sessions_using(role, project, &target.path));
    }
    stop_engines(&bound).await?;

    git_worktree::release_sessions(role, project, &bound)?;
    let released = bound.len();
    for target in &clean {
        if let Err(reason) = git_worktree::remove_as(
            dir,
            Path::new(&target.path),
            origin.clone(),
            review_confirmed,
            SWITCH_TIMEOUT,
            REMOVE_TIMED_OUT,
        )
        .await
        {
            kept.push(GitWorktreeKept {
                path: target.path.clone(),
                reason,
            });
        }
        crate::session_worktrees::forget_tree(&target.path);
    }
    Ok((released, kept))
}

/// 「清理一棵」（浮层一行上的按钮）。脏则拒绝（`[worktree_dirty]`）；这棵树里有回合在跑则
/// 等一等；用着它的会话回到主目录，树删掉。
#[tauri::command]
pub(crate) async fn git_worktree_remove_tree(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: Option<String>,
    path: String,
    confirm: Option<bool>,
) -> Result<GitWorktreeRemoveResult, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;
    let role = worktree_role(&registry, &agent_id)?;
    let project = dir.to_string_lossy().to_string();

    let target = validate_managed_tree(&dir, &path).await?;
    refuse_while_running_in_tree(&app, state.inner(), &project, &target.path).await?;

    let (released, kept) = stop_and_remove(
        &app,
        &agent_id,
        &dir,
        &project,
        role,
        &[target],
        confirm.unwrap_or(false),
    )
    .await?;
    let info = worktree_info(
        &app,
        state.inner(),
        &registry,
        &agent_id,
        &dir,
        session_id.as_deref(),
    )
    .await?;
    Ok(GitWorktreeRemoveResult {
        info,
        released,
        kept,
    })
}

/// 停引擎 + 改记录 + 删树的公共段（「清理一棵」和「停用并清理」共用；先查脏在
/// [`remove_worktree_targets`] 里已经做了）。
async fn stop_and_remove(
    app: &AppHandle,
    agent_id: &str,
    dir: &Path,
    project: &str,
    role: &dyn WorktreeSessionAdapter,
    targets: &[GitWorktree],
    review_confirmed: bool,
) -> Result<(usize, Vec<GitWorktreeKept>), String> {
    let agent_for_stop = agent_id.to_string();
    let app_for_stop = app.clone();
    remove_worktree_targets_with(
        dir,
        project,
        role,
        targets,
        crate::safe_delete::DeleteOrigin::user("工作树清理"),
        review_confirmed,
        |sessions| {
        let app = app_for_stop.clone();
        let agent_id = agent_for_stop.clone();
        // 会话号先抄出来：交给引擎退出那一步的将来不借调用方的东西
        let session_ids: Vec<String> = sessions.iter().map(|s| s.session_id.clone()).collect();
        async move {
            for session_id in &session_ids {
                match crate::chat::stop_session_engine(&app, &agent_id, session_id).await {
                    SessionEngineStop::NoProcess
                    | SessionEngineStop::Stopped
                    | SessionEngineStop::Terminated => {}
                    SessionEngineStop::StillFinishing | SessionEngineStop::TerminateFailed => {
                        return Err("这个会话的引擎还没退干净，稍等一下再试。".to_string());
                    }
                }
            }
            Ok(())
        }
    },
    )
    .await
}

/// 「停用并清理」：按整组算。新对话：把拨开的开关撤掉。已有的会话：模式关掉，它名下**干净**的
/// 树全删（用着那些树的会话——它自己和从它分叉出来的——回到主目录）；脏的留着、原因说明。
/// 有回合正在哪棵树里跑 → 那一棵不动也不删（别的照做），闸按树不按项目。
#[tauri::command]
pub(crate) async fn git_worktree_remove(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: Option<String>,
    confirm: Option<bool>,
) -> Result<GitWorktreeRemoveResult, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;
    let role = worktree_role(&registry, &agent_id)?;
    let project = dir.to_string_lossy().to_string();

    if is_new_conversation(session_id.as_deref()) {
        crate::session_worktrees::disarm_next_session(&agent_id, &project);
        let info = worktree_info(
            &app,
            state.inner(),
            &registry,
            &agent_id,
            &dir,
            session_id.as_deref(),
        )
        .await?;
        return Ok(GitWorktreeRemoveResult {
            info,
            released: 0,
            kept: Vec::new(),
        });
    }
    let sid = session_id.as_deref().unwrap_or_default();

    // 这一组的树：名字带会话短号的那些，加上此刻正在用的这一棵（别的名字建的也算它的）。
    let mut targets = git_worktree::trees_of_session(&dir, sid).await?;
    if let Some(active) =
        crate::chat::session_worktree_dir(&app, state.inner(), &agent_id, &project, sid, false)
            .await
    {
        if git_worktree::is_managed_under(&dir, Path::new(&active))
            && !targets
                .iter()
                .any(|tree| git_worktree::same_path(&tree.path, &active))
        {
            targets.push(git_worktree::describe(Path::new(&active)).await?);
        }
    }
    // 有回合正在跑的树这一回不动（不拆人家脚下的台）；其余的照常收拾。
    let mut to_clean = Vec::new();
    let mut kept_busy = Vec::new();
    for target in &targets {
        if refuse_while_running_in_tree(&app, state.inner(), &project, &target.path)
            .await
            .is_err()
        {
            kept_busy.push(GitWorktreeKept {
                path: target.path.clone(),
                reason: format!(
                    "{}这棵树里有回合还在跑，这一回没动它。",
                    crate::commands::git_branch::TURN_RUNNING_PREFIX
                ),
            });
        } else {
            to_clean.push(target.clone());
        }
    }
    let (released, mut kept) = stop_and_remove(
        &app,
        &agent_id,
        &dir,
        &project,
        role,
        &to_clean,
        confirm.unwrap_or(false),
    )
    .await?;
    kept.extend(kept_busy);
    // 模式关掉（连目的地一起清）；先删树再关——删树那一步会把指向它们的目的地清掉。
    let _ = crate::session_worktrees::set_mode(sid, false);

    let info = worktree_info(
        &app,
        state.inner(),
        &registry,
        &agent_id,
        &dir,
        session_id.as_deref(),
    )
    .await?;
    Ok(GitWorktreeRemoveResult {
        info,
        released,
        kept,
    })
}

// ── 智能体的工具（jishu-worktree.ts 经 hub_invoke 桥调这里；建 / 列 / 进入 / 删）──

/// 工具入口的「模式没开就拒绝」：模式关了以后还活着的旧引擎里工具还在，放行了它会绕过「停用」
/// 接着建树 / 进树（入口闸在 [`worktree_tool_action`]，单独拆出来是为了给这一道闸上单测）。
fn refuse_when_mode_off(session_id: &str) -> Result<(), String> {
    if crate::session_worktrees::mode_on(session_id) {
        Ok(())
    } else {
        Err(
            "这个会话没有开 Worktree 模式，工作树工具做不了（模式已停用，或这个会话不在模式里）。"
                .to_string(),
        )
    }
}

/// 智能体经工具对它这个会话的工作树做的事。`params` 从扩展来：
/// `{ session_id, cwd, action, name?, base? }`——`cwd` 是引擎进程的工作目录（主目录，或它正待着
/// 的那棵树），项目从这里归算。回 `Ok(json)`，其中 `message` 是给智能体看的回话。
pub(crate) async fn worktree_tool_action(
    app: AppHandle,
    state: &Mutex<AppState>,
    params: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let session_id = params
        .get("session_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("worktree_action 参数缺少 session_id")?
        .to_string();
    let cwd = params
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or("worktree_action 参数缺少 cwd")?;
    let action = params
        .get("action")
        .and_then(|v| v.as_str())
        .ok_or("worktree_action 参数缺少 action")?;
    // 项目：在树里就从树归算回项目；在主目录就是主目录。
    let cwd_path = Path::new(cwd);
    let project_dir = git_worktree::project_of_managed(cwd_path)
        .or_else(|| {
            // 主目录下面一点的子目录也归这个项目（找 .git 往上走由 is_git_repo 兜）
            Some(cwd_path.to_path_buf())
        })
        .ok_or_else(|| format!("认不出项目目录（{cwd}）"))?;
    let dir = git_project_dir(
        &project_dir.to_string_lossy(),
        "这个目录不在 git 仓库里，用不了工作树。",
    )
    .await?;
    let project = dir.to_string_lossy().to_string();
    let registry = {
        state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?
            .registry
            .clone()
    };
    let role =
        worktree_role(&registry, "jishu-self").map_err(|_| "这家智能体不支持工作树".to_string())?;
    refuse_when_mode_off(&session_id)?;

    match action {
        // 建：起名（默认 wt-<会话短号>-<序号>；给了名字也带上会话前缀，谁的树归谁）、选基点
        //（默认主目录当前的 HEAD）。建完不进——「进入」是另一个动作。
        "create" => {
            let base = params
                .get("base")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("HEAD");
            let custom = params
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty());
            // 先把工作树的目录从主目录的 git 状态里藏起来，再建——建的过程里也不会多出东西
            git_worktree::ensure_excluded(&dir).await?;
            let (tree, name) = match custom {
                Some(given) => {
                    let name = format!(
                        "{}{}",
                        git_worktree::session_tree_prefix(&session_id),
                        git_worktree::sanitize_tree_name(given)
                    );
                    // 带名字的：同名就是复用（任务侧共用组的语义），不用串行。
                    (
                        git_worktree::add_named(&dir, &name, base, SWITCH_TIMEOUT, ADD_TIMED_OUT)
                            .await?,
                        name,
                    )
                }
                // 不带名字的：算号 + 建树走会话串行锁，成为一个不可分割的步骤——同一拍并行的
                // 两次 create 各自建出两棵，不各自算出同一个号再「复用」成一棵。
                None => {
                    git_worktree::add_default_for_session(
                        &dir,
                        &session_id,
                        base,
                        SWITCH_TIMEOUT,
                        ADD_TIMED_OUT,
                    )
                    .await?
                }
            };
            // 「从哪拉的」记在会话自己的小文件里（告知话术要说；树本身不建登记表）
            crate::session_worktrees::set_tree_base(&session_id, &name, base)?;
            let message = crate::command_center::prompt_render::render(
                &crate::agent::internal_prompts::PROMPT_WORKTREE_TOOL_CREATED,
                &[],
                &[
                    ("path", tree.path.as_str()),
                    ("branch", tree.branch.as_deref().unwrap_or("（游离 HEAD）")),
                    ("base", base),
                ],
            );
            Ok(serde_json::json!({
                "message": message,
                "path": tree.path,
                "branch": tree.branch,
            }))
        }
        // 列：这个会话名下的树，一行一棵（路径、分支、谁在用、脏不脏）。
        "list" => {
            let info = worktree_info(
                &app,
                state,
                &registry,
                "jishu-self",
                &dir,
                Some(&session_id),
            )
            .await?;
            let lines: Vec<String> = info
                .trees
                .iter()
                .map(|tree| {
                    format!(
                        "- {}（分支 {}，{}，{}）",
                        tree.path,
                        tree.branch.as_deref().unwrap_or("（游离 HEAD）"),
                        match tree.used_by.as_str() {
                            "main" => "本会话在用",
                            "session" => "别的会话在用",
                            "subagent" => "子代理在用",
                            _ => "没人用",
                        },
                        if tree.dirty {
                            "有没提交的改动"
                        } else {
                            "干净"
                        },
                    )
                })
                .collect();
            let message = crate::command_center::prompt_render::render(
                &crate::agent::internal_prompts::PROMPT_WORKTREE_TOOL_LISTED,
                &[("has", !lines.is_empty()), ("empty", lines.is_empty())],
                &[("lines", &lines.join("\n"))],
            );
            Ok(serde_json::json!({
                "message": message,
                "trees": info.trees,
                "active": info.active,
            }))
        }
        // 进入：本回合还在原目录，下一回合起在新树里跑。
        "enter" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or("enter 参数缺少 path")?;
            let tree = validate_managed_tree(&dir, path).await?;
            let base =
                crate::session_worktrees::tree_base_of(&session_id, &tree_path_name(&tree.path));
            crate::session_worktrees::set_tree_with_base(
                &session_id,
                Some(&tree.path),
                base.as_deref(),
            )?;
            let message = crate::command_center::prompt_render::render(
                &crate::agent::internal_prompts::PROMPT_WORKTREE_TOOL_ENTERED,
                &[("has_base", base.is_some())],
                &[
                    ("path", tree.path.as_str()),
                    ("branch", tree.branch.as_deref().unwrap_or("（游离 HEAD）")),
                    ("base", base.as_deref().unwrap_or("")),
                ],
            );
            Ok(serde_json::json!({
                "message": message,
            }))
        }
        // 删一棵：脏则拒绝；有回合在里面跑则等它结束。
        "delete" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or("delete 参数缺少 path")?;
            let target = validate_managed_tree(&dir, path).await?;
            refuse_while_running_in_tree(&app, state, &project, &target.path).await?;
            let (released, kept) =
                stop_and_remove(&app, "jishu-self", &dir, &project, role, &[target], false).await?;
            if let Some(kept) = kept.first() {
                return Ok(serde_json::json!({
                    "message": format!("没删掉：{}", kept.reason),
                }));
            }
            Ok(serde_json::json!({
                "message": crate::command_center::prompt_render::render(
                    &crate::agent::internal_prompts::PROMPT_WORKTREE_TOOL_REMOVED,
                    &[],
                    &[("released", &released.to_string())],
                ),
            }))
        }
        other => Err(format!("认不出的 action：{other}")),
    }
}

/// 树路径最后一段的名字（建树时定的名字）。
fn tree_path_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 新对话的判定：没有会话号，或者只有临时号（界面在新对话里用 `pending-<时间>`）。
    #[test]
    fn a_missing_or_transient_session_id_means_a_new_conversation() {
        assert!(is_new_conversation(None));
        assert!(is_new_conversation(Some("")));
        assert!(is_new_conversation(Some("pending-1700000000000")));
        assert!(is_new_conversation(Some("new_session_abc")));
        assert!(!is_new_conversation(Some("01a2439e-b84b-71ad")));
    }

    /// 工具入口的「模式没开就拒绝」：模式关了以后还活着的旧引擎里工具还在，不能再经它建树 / 进树。
    #[test]
    fn the_tool_refuses_when_the_mode_is_off() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let home = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("JISHU_HUB_HOME");
        std::env::set_var("JISHU_HUB_HOME", home.path());
        let sid = "01a2b3c4-1111-2222-3333-444444444444";
        assert!(
            refuse_when_mode_off(sid)
                .unwrap_err()
                .contains("没有开 Worktree 模式"),
            "从没开过：拒绝"
        );
        crate::session_worktrees::set_mode(sid, true).unwrap();
        assert!(refuse_when_mode_off(sid).is_ok(), "开了模式：放行");
        crate::session_worktrees::set_mode(sid, false).unwrap();
        assert!(refuse_when_mode_off(sid).is_err(), "停用以后：再拒绝");
        match prev {
            Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
            None => std::env::remove_var("JISHU_HUB_HOME"),
        }
    }

    /// 返回形状：停用结果摊平了那一栏的样子，另加做成了什么（前端 `GitWorktreeRemoveResult` 同名）。
    #[test]
    fn remove_result_flattens_the_worktree_info() {
        let kept = GitWorktreeKept {
            path: "D:/p/.jishu-hub/worktrees/wt-x".to_string(),
            reason: "[worktree_dirty] D:/p/.jishu-hub/worktrees/wt-x".to_string(),
        };
        let json = serde_json::to_value(GitWorktreeRemoveResult {
            info: GitWorktreeInfo {
                mode: false,
                active: None,
                trees: Vec::new(),
            },
            released: 2,
            kept: vec![kept],
        })
        .unwrap();
        let keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys, vec!["active", "kept", "mode", "released", "trees"]);
        assert_eq!(json["released"], 2);
        assert_eq!(json["kept"][0]["path"], "D:/p/.jishu-hub/worktrees/wt-x");
    }

    /// C6（评审 P2-6，按整组重述）：工作树里有没提交的改动时它在 `kept` 里、引擎的退出一次都
    /// 不能被调（编排本体把「叫引擎退出」作为注入的一步——计数器是 0 就是没调过）；**干净**的
    /// 那几棵照删。目录原样留着。注入的那一步真的会被调到。
    ///
    /// 全程临时 home + 临时仓库：会话记录写在临时 home 的项目会话目录下（工作目录指向工作树），
    /// 「引擎退出」注入一个带计数器的替身。
    #[test]
    fn a_dirty_worktree_is_kept_while_clean_ones_are_removed() {
        use crate::agent::jishu_self::JishuSelfAgent;
        use crate::agent::traits::TransportAdapter as _;
        use crate::git_worktree::{ADD_TIMED_OUT, DIRTY_PREFIX};
        use std::rc::Rc;

        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        if !git_worktree_is_available() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let agent = JishuSelfAgent::new();
        let role = agent.as_worktree_sessions().expect("pi 通道有这个角色");

        let repo = temp_repo_with_commit();
        let project = repo.path();
        let project_string = project.to_string_lossy().to_string();
        let dirty = block_on(git_worktree::add(
            project,
            std::time::Duration::from_secs(60),
            ADD_TIMED_OUT,
        ))
        .expect("add dirty");
        let clean = block_on(git_worktree::add(
            project,
            std::time::Duration::from_secs(60),
            ADD_TIMED_OUT,
        ))
        .expect("add clean");
        // 脏的那棵：一个没跟踪的新文件
        std::fs::write(Path::new(&dirty.path).join("uncommitted.txt"), "dirty\n").expect("write");

        // 会话记录：临时 home 的项目会话目录下。sess-w 用着**干净**的那棵（它要被停引擎、回主目录）；
        // sess-d 用着脏的那棵（那棵不删，它一个指头都不动）。
        let session_dir = crate::agent::jishu_self::pi_session::pi_session_dir_for_home(
            _home.path(),
            &project_string,
        );
        std::fs::create_dir_all(&session_dir).expect("mkdir session dir");
        for (stamp, id, cwd) in [
            ("2026-12-10T00-00-01-000Z", "sess-w", &clean.path),
            ("2026-12-10T00-00-02-000Z", "sess-d", &dirty.path),
        ] {
            let header = serde_json::json!({
                "type": "session",
                "id": id,
                "cwd": cwd,
            })
            .to_string();
            std::fs::write(
                session_dir.join(format!("{stamp}_{id}.jsonl")),
                format!("{header}\n{{\"type\":\"message\",\"id\":\"m\"}}\n"),
            )
            .expect("write session");
        }

        let stopped = Rc::new(std::cell::RefCell::new(Vec::<String>::new()));
        let recorder = stopped.clone();
        let (released, kept) = block_on(remove_worktree_targets(
            project,
            &project_string,
            role,
            &[dirty.clone(), clean.clone()],
            |sessions| {
                let recorder = recorder.clone();
                let ids: Vec<String> = sessions.iter().map(|s| s.session_id.clone()).collect();
                async move {
                    recorder.borrow_mut().extend(ids);
                    Ok(())
                }
            },
        ))
        .expect("整组里干净的那棵照删");
        assert!(Path::new(&dirty.path).is_dir(), "脏的目录要原样留着");
        assert!(!Path::new(&clean.path).exists(), "干净的照旧删得掉");
        assert_eq!(kept.len(), 1, "脏的那一棵进了 kept：{kept:?}");
        assert!(
            kept[0].reason.starts_with(DIRTY_PREFIX),
            "{:?}",
            kept[0].reason
        );
        assert_eq!(kept[0].path, dirty.path);
        // 用着干净那棵的 sess-w 被叫停、回了主目录；用着脏那棵的 sess-d 一次都不碰
        //（脏的那棵不删，停了它的引擎是白停——下一句话要冷启动）。
        assert_eq!(released, 1, "sess-w 回到主目录");
        assert_eq!(
            stopped.borrow().as_slice(),
            ["sess-w"],
            "叫引擎退出只被调了 sess-w 这一次"
        );
        // sess-d 的记录原样指着脏的那棵。
        assert_eq!(
            role.session_worktree("sess-d", &project_string)
                .map(|s| s.worktree_path),
            Some(dirty.path.clone())
        );
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime")
            .block_on(f)
    }

    fn git_worktree_is_available() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    /// 带一次提交的临时仓库（主分支 main）；git 没装时整条用例在上面跳过。
    fn temp_repo_with_commit() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(dir.path())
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
        };
        git(&["init", "--quiet"]);
        git(&["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(dir.path().join("a.txt"), "hello\n").expect("write");
        git(&["add", "a.txt"]);
        git(&["commit", "--quiet", "-m", "init"]);
        dir
    }
}
