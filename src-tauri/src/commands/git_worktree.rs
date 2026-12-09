//! v0.10.1 需求2：git 分支浮层最下面一栏「Worktree」的后端命令。
//!
//! git 的事在 `crate::git_worktree`，会话记录的事在各家智能体的 `WorktreeSessionAdapter`；这里只做
//! 编排，给前端三个命令：
//! - [`git_worktree_info`]：这个会话在不在工作树里、新对话的开关是不是已经打开。不是 git 项目、或
//!   这家智能体不支持会话级工作树 → `None`（界面不画这一栏，和徽标同一规则）。
//! - [`git_worktree_add`]：打开开关——给下一个新对话备一个工作树（已经有没人用的就用它）。
//! - [`git_worktree_remove`]：「停用并清理」——用着这个工作树的会话回到主目录，再删工作树。
//!
//! 两条硬规矩和切分支同一处：这个项目里有会话的回合在跑就不动（`refuse_while_running`）；工作树里
//! 有没提交的改动时不删，回 `[worktree_dirty]`，工作树原样留着。结构化错误都带稳定前缀，前端按
//! 前缀换成界面语言的说明。

use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::AppHandle;

use crate::agent::{AgentRegistry, WorktreeSession, WorktreeSessionAdapter};
use crate::chat::SessionEngineStop;
use crate::commands::git_branch::{
    is_git_repo, refuse_while_running, resolve_dir, SWITCH_TIMEOUT,
};
use crate::git_worktree::{self, GitWorktree, SessionWorktree, ADD_TIMED_OUT, REMOVE_TIMED_OUT};
use crate::AppState;

/// 浮层里那一栏要的东西。字段名跨端原样序列化（前端 `GitWorktreeInfo` 同名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeInfo {
    /// 当前会话正在用的工作树（会话已经有号、它的记录指向一个工作树）。
    pub active: Option<GitWorktree>,
    /// 新对话的开关已经打开：下一个新对话用这个工作树（还没有会话在用）。
    pub pending: Option<GitWorktree>,
}

/// 没删掉的工作树和原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeKept {
    pub path: String,
    /// 没删掉的原因：`[worktree_dirty] <路径>`，或者 git 自己的话。
    pub reason: String,
}

/// 「停用并清理」的结果：收拾完之后那一栏的样子 + 做成了什么。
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
    session_id.is_none_or(|sid| sid.trim().is_empty() || crate::agent::command_config::is_transient_session_id(sid))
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

/// 同上，但不支持时按「不支持」报（给会改东西的两个命令用）。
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

/// 现在这一栏的样子。调用方已经确认过：是 git 项目、这家智能体支持工作树。
async fn worktree_info(
    app: &AppHandle,
    state: &Mutex<AppState>,
    registry: &AgentRegistry,
    agent_id: &str,
    dir: &Path,
    session_id: Option<&str>,
) -> Result<GitWorktreeInfo, String> {
    let role = git_worktree::role_of(registry, agent_id);
    let Some(role) = role else {
        return Ok(GitWorktreeInfo { active: None, pending: None });
    };
    let project = dir.to_string_lossy().to_string();
    if is_new_conversation(session_id) {
        let pending = git_worktree::standby(dir, role).await?;
        return Ok(GitWorktreeInfo { active: None, pending });
    }
    // 已有的会话：在不在工作树里看它自己的记录。记录指向的工作树已经不在了，这一问会顺手让它回到
    // 主目录（引擎不在跑的时候），所以这里回的永远是「还在的那个」。
    let active = match crate::chat::session_worktree_dir(app, state, agent_id, &project, session_id.unwrap_or_default(), true).await {
        Some(path) => Some(git_worktree::describe(Path::new(&path)).await?),
        None => None,
    };
    Ok(GitWorktreeInfo { active, pending: None })
}

/// 这一栏此刻的样子。不是 git 项目、或者这家智能体不支持会话级工作树 → `None`（界面不画）。
/// `session_id` 空 / 临时号 = 新对话：看的是「开关打没打开」；已有的会话：看它在不在工作树里。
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
    // 绝大多数项目从来没建过工作树：放工作树的目录都不存在。这一问徽标每次挂载都要发，
    // 走到这儿就回——不起 git、不读会话记录。（不是 git 项目时回的也是这一份空答案：那一栏只画在
    // 浮层里，而浮层只有 git 项目才有。）
    if !git_worktree::managed_root(&dir).is_dir() {
        return Ok(Some(GitWorktreeInfo { active: None, pending: None }));
    }
    let Ok(dir) = git_project_dir(&project_path, "").await else {
        return Ok(None);
    };
    worktree_info(&app, state.inner(), &registry, &agent_id, &dir, session_id.as_deref())
        .await
        .map(Some)
}

/// 打开「本次使用 Worktree」：给下一个新对话备一个工作树——已经有没人用的就用它，没有就新建
/// （新分支从当前的 HEAD 拉，主目录一个文件不动）。已有的会话不能改用工作树（`[worktree_started]`）：
/// 它的记录里记着项目目录，引擎做不到带着记录换目录。
#[tauri::command]
pub(crate) async fn git_worktree_add(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: Option<String>,
) -> Result<GitWorktreeInfo, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;
    let role = worktree_role(&registry, &agent_id)?;
    let project = dir.to_string_lossy().to_string();

    if !is_new_conversation(session_id.as_deref()) {
        // 已经有号的会话：本来就在工作树里的不用再打开；不在的不能改用
        return match git_worktree::session_worktree(Some(role), &project, session_id.as_deref().unwrap_or_default()) {
            SessionWorktree::Live(path) => Ok(GitWorktreeInfo {
                active: Some(git_worktree::describe(Path::new(&path)).await?),
                pending: None,
            }),
            _ => Err(format!(
                "{}这个对话已经开始，不能改用工作树；新建对话时可以打开这个开关。",
                git_worktree::STARTED_PREFIX
            )),
        };
    }

    refuse_while_running(&app, &dir)?;
    // 先把工作树的目录从主目录的 git 状态里藏起来，再建——建的过程里也不会多出东西
    git_worktree::ensure_excluded(&dir).await?;
    let pending = match git_worktree::standby(&dir, role).await? {
        Some(ready) => ready,
        None => git_worktree::add(&dir, SWITCH_TIMEOUT, ADD_TIMED_OUT).await?,
    };
    Ok(GitWorktreeInfo {
        active: None,
        pending: Some(pending),
    })
}

/// 「停用并清理」。新对话：把给它备着的工作树删掉。已有的会话：让用着这个工作树的会话（它自己，
/// 加上从它分叉出来、记录也指向同一个工作树的那些）回到主目录，再删工作树。
/// 有没提交的改动时什么都不动；删到一半被别的程序占着之类的原因删不掉，会话照旧回到主目录，
/// 工作树留在 `kept` 里说明原因。
#[tauri::command]
pub(crate) async fn git_worktree_remove(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    project_path: String,
    agent_id: String,
    session_id: Option<String>,
) -> Result<GitWorktreeRemoveResult, String> {
    let registry = require_worktree_registry(state.inner(), &agent_id)?;
    let dir = git_project_dir(&project_path, "这个项目不是 git 仓库，用不了工作树。").await?;
    let role = worktree_role(&registry, &agent_id)?;
    let project = dir.to_string_lossy().to_string();

    refuse_while_running(&app, &dir)?;

    // 要收拾哪些工作树、哪些会话在用着它们
    let mut bound: Vec<WorktreeSession> = Vec::new();
    let targets: Vec<GitWorktree> = if is_new_conversation(session_id.as_deref()) {
        git_worktree::standbys(&dir, role).await?
    } else {
        match git_worktree::session_worktree(Some(role), &project, session_id.as_deref().unwrap_or_default()) {
            SessionWorktree::Live(path) => {
                // 只收拾这个项目里建的工作树：会话记录指向别处（别的项目的工作树）的不在这里碰
                if !git_worktree::is_managed_under(&dir, Path::new(&path)) {
                    return Err(format!("这个会话用的工作树（{path}）不是本项目里建的，不能在这里停用它。"));
                }
                let target = git_worktree::describe(Path::new(&path)).await?;
                bound = git_worktree::sessions_using(role, &project, &path);
                vec![target]
            }
            // 记录还指着它、目录已经不在了：只要让会话回到主目录
            SessionWorktree::Lost(session) => {
                bound = git_worktree::sessions_using(role, &project, &session.worktree_path);
                Vec::new()
            }
            // 已有的会话本来就不在工作树里：没有东西要收拾
            SessionWorktree::Main => Vec::new(),
        }
    };

    // 用着这些工作树的会话：先叫它们的引擎退出——Windows 上进程占着目录 git 删不掉，引擎还在写
    // 记录的时候也不能改它的记录。限时内没退干净就什么都不动，让人稍后再试。
    for session in &bound {
        match crate::chat::stop_session_engine(&app, &agent_id, &session.session_id).await {
            SessionEngineStop::NoProcess | SessionEngineStop::Stopped | SessionEngineStop::Terminated => {}
            SessionEngineStop::StillFinishing | SessionEngineStop::TerminateFailed => {
                return Err("这个会话的引擎还没退干净，稍等一下再试。".to_string());
            }
        }
    }
    // 有没提交的改动：什么都先不动（git 自己删工作树前也是这么查的）
    for target in &targets {
        if git_worktree::is_dirty(Path::new(&target.path)).await? {
            return Err(format!("{}{}", git_worktree::DIRTY_PREFIX, target.path));
        }
    }

    git_worktree::release_sessions(role, &project, &bound)?;
    let mut kept = Vec::new();
    for target in &targets {
        if let Err(reason) =
            git_worktree::remove(&dir, Path::new(&target.path), SWITCH_TIMEOUT, REMOVE_TIMED_OUT).await
        {
            kept.push(GitWorktreeKept { path: target.path.clone(), reason });
        }
        git_worktree::forget_claim(&target.path);
    }

    let info = worktree_info(&app, state.inner(), &registry, &agent_id, &dir, session_id.as_deref()).await?;
    Ok(GitWorktreeRemoveResult { info, released: bound.len(), kept })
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

    /// 返回形状：停用结果摊平了那一栏的样子，另加做成了什么（前端 `GitWorktreeRemoveResult` 同名）。
    #[test]
    fn remove_result_flattens_the_worktree_info() {
        let kept = GitWorktreeKept {
            path: "D:/p/.jishu-hub/worktrees/wt-x".to_string(),
            reason: "[worktree_dirty] D:/p/.jishu-hub/worktrees/wt-x".to_string(),
        };
        let json = serde_json::to_value(GitWorktreeRemoveResult {
            info: GitWorktreeInfo { active: None, pending: None },
            released: 2,
            kept: vec![kept],
        })
        .unwrap();
        let keys: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["active", "kept", "pending", "released"]);
        assert_eq!(json["released"], 2);
        assert_eq!(json["kept"][0]["path"], "D:/p/.jishu-hub/worktrees/wt-x");
    }
}
