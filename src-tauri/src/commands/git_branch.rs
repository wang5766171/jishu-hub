//! v0.10.0 需求5 第 6 条：输入框「+」旁的 git 分支徽标（后端）。
//!
//! 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能，注意这是识别到当前项目是git项目才出现」。
//! 这里只做一件事：拿系统 git 的结果交给前端。不引 git 库（为几个查询去编译 libgit2 不值），前端不拼命令。
//!
//! - 起进程是阻塞 IO：走 tokio 进程 + 期限，不占主线程；超时杀掉整棵进程树。只读查询 5 秒；切换 /
//!   新建分支要改写工作区，给 10 分钟（杀在半路仓库会停在「切了一半」）；拉取 60 秒。
//! - 不是 git 仓库、或机器上没有 git → `Ok(None)`（前端不画徽标），不算错误；超时、git 自己报错才是 `Err`。
//! - 一律不给交互（`GIT_TERMINAL_PROMPT=0`）：拉取时要凭据就按失败报，不挂在没人看的弹窗上。
//! - 只读查询带 `GIT_OPTIONAL_LOCKS=0`：git 不顺手刷新索引，不动用户工作区的状态。
//! - 这个项目里有会话的回合在跑（任何会话，含指挥台在后台跑的步骤会话）时不动分支：执行前在
//!   进程表上把关（`refuse_while_running`），读分支信息时把这个数带给前端去置灰。
//! - v0.10.1 需求2：会话在 hub 建的 git 工作树里跑时，前端多传一个 `worktreePath`——git 的命令改在
//!   工作树里跑（徽标和浮层说的是这个会话脚下那个目录的分支）；「有几个回合在跑」照旧按项目数
//!   （工作树里的会话也归这个项目）。工作树本身的建 / 列 / 删在 `commands::git_worktree`。

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

use crate::chat::ActiveChatSession;
use crate::process_command::{extend_path_for_child_tokio, tokio_no_window};

/// 只读查询的期限。
pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// 切换 / 新建分支：`git switch` 要改写工作区的文件（大仓库、慢硬盘、杀毒软件实时扫描时可能要
/// 好一会儿），给分钟级。它不能按只读查询的 5 秒切——杀在半路，一部分文件已经是新分支的内容、
/// 分支指针却还在旧的上面，仓库停在「切了一半」（收口批评审 R-C P1-1）。
pub(crate) const SWITCH_TIMEOUT: Duration = Duration::from_secs(600);
/// 「拉取更新」走网络，给长一些。
const PULL_TIMEOUT: Duration = Duration::from_secs(60);

/// 只读查询 / 拉取超时后的话。
pub(crate) const READ_TIMED_OUT: &str =
    "git 超过 {secs} 秒仍未结束，已强制结束——多半是网络不通，或它在等人输入凭据。";
/// 切换分支超时后的话：明说工作区可能只切了一半，让人先看一眼再决定。
const SWITCH_TIMED_OUT: &str = "切换分支超过 {secs} 秒还没结束，已强制结束。切换可能只做了一半：\
请先在终端里用 git status 看一眼工作区的状态，再决定要不要重试。";

/// 结构化错误前缀：这个项目里有会话的回合还在进行，不动分支（前端按前缀判断、换成界面语言的说明）。
pub(crate) const TURN_RUNNING_PREFIX: &str = "[turn_running] ";
/// 结构化错误前缀：随命令传上来的工作树路径不是这个项目里 hub 建的那一种（v0.10.1 需求2）。
const OUTSIDE_PREFIX: &str = "[worktree_outside] ";

/// 一条本地分支。字段名跨端原样序列化（前端 `GitBranch` 同名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
}

/// 项目当前的分支情况。`current`：当前分支名，游离 HEAD 时是短哈希。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitBranchInfo {
    pub current: String,
    /// HEAD 没有指向任何分支（游离 HEAD）。
    pub detached: bool,
    pub branches: Vec<GitBranch>,
    /// 这个项目里此刻有几个会话的回合在跑（任何会话，含指挥台在后台跑的步骤会话）。大于 0 时
    /// 前端把切换 / 新建 / 拉取置灰——别在智能体干到一半时换它脚下的分支（收口批评审 R-C P1-2：
    /// 此前只看「我正看着的这个会话」，同一个项目里别的会话在跑时照样能切）。
    pub running_turns: usize,
}

/// 「拉取更新」的结果：分支情况 + git 自己说的一句结果（「Already up to date.」或快进摘要）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitPullResult {
    #[serde(flatten)]
    pub info: GitBranchInfo,
    pub summary: String,
}

fn git_command(dir: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        // v0.10.1 评审修复 C10：错误原话固定成英文——前端的「git 原话翻成人话」
        // （features/git-branch/git-failure.ts）按英文片段认，git 被用户环境设成别的语言时认不出；
        // 后端不再按原话判对错（能按退出码判的都改成退出码了），原话只给人看和给前端翻。
        .env("LC_ALL", "C")
        .kill_on_drop(true);
    tokio_no_window(&mut cmd);
    extend_path_for_child_tokio(&mut cmd);
    cmd
}

/// 起不来的那一下单独标出来：机器上没有 git 时上层按「不可用」处理，不算错误。
pub(crate) const UNAVAILABLE_PREFIX: &str = "[git-unavailable] ";

/// 起一次 git。`timed_out`：到点没结束的话（`{secs}` 换成秒数）——只读查询和切换分支说的不一样。
/// 工作树的命令（`commands::git_worktree`）也用它，口径一致：不给交互、不占主线程、超时杀整棵进程树。
pub(crate) async fn run_git(
    dir: &Path,
    args: &[&str],
    limit: Duration,
    timed_out: &str,
) -> Result<Output, String> {
    let mut cmd = git_command(dir);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd
        .spawn()
        .map_err(|e| format!("{UNAVAILABLE_PREFIX}起不了 git：{e}"))?;
    let pid = child.id();
    let waiter = tokio::spawn(async move { child.wait_with_output().await });
    match tokio::time::timeout(limit, waiter).await {
        Ok(joined) => Ok(joined
            .map_err(|e| format!("git 的等待异常结束：{e}"))?
            .map_err(|e| format!("git 没有正常结束：{e}"))?),
        Err(_) => {
            if let Some(pid) = pid {
                if let Err(e) = crate::process_control::terminate_process_tree(pid) {
                    log::warn!("结束超时的 git 进程树失败（pid {pid}）: {e}");
                }
            }
            Err(timed_out.replace("{secs}", &limit.as_secs().to_string()))
        }
    }
}

/// 这个项目里有几个会话的回合在跑。项目按编码后的名字比（进程表里记的是编码），不分大小写
/// （Windows 路径）。
pub(crate) fn running_in_project(sessions: &[ActiveChatSession], project_path: &str) -> usize {
    let wanted = crate::project::encode_project_path(project_path);
    sessions
        .iter()
        .filter(|session| session.project_encoded.eq_ignore_ascii_case(&wanted))
        .count()
}

/// 此刻这个项目里有几个会话的回合在跑（进程表）。
fn running_now(app: &AppHandle, project_path: &str) -> usize {
    running_in_project(&crate::chat::running_turn_sessions(app), project_path)
}

/// 这个项目里有会话的回合还在跑 → 不动分支。界面上按「我正看着的这个会话」置灰只是一层提示，这里是
/// 执行前的闸：从点击到 git 真正跑起来之间回合才开始、或者同一个项目里别的会话在跑，都挡在这里。
/// `dir` 是**项目目录**（回合按项目数）；git 在哪个目录里跑是另一回事（[`git_dir`]）。
pub(crate) fn refuse_while_running(app: &AppHandle, dir: &Path) -> Result<(), String> {
    let running = running_now(app, &dir.to_string_lossy());
    if running > 0 {
        return Err(format!(
            "{TURN_RUNNING_PREFIX}这个项目里有 {running} 个会话的回合还在进行，现在动分支会换掉它们脚下的分支；等它们结束（或先停止）再切。"
        ));
    }
    Ok(())
}

/// git 的一句话结果（去首尾空白）。
pub(crate) fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

/// git 失败时把它自己的话带出来（切分支被未提交改动挡住之类的原因在里面），不另编。
/// `what` 是「刚才在做的事」，拼成「<做了什么>失败：<git 的原话>」——前端按这个形状翻成人话
/// （`explainGitFailure`），这里改了形状要一起改。
pub(crate) fn failed(what: &str, output: &Output) -> String {
    let detail = text(&output.stderr);
    if detail.is_empty() {
        format!("{what}失败（git 退出码 {:?}）", output.status.code())
    } else {
        format!("{what}失败：{detail}")
    }
}

/// `for-each-ref --format=%(refname:short) refs/heads` 的输出 → 本地分支名（去空行、去重、按名字排，
/// 不分大小写——git 自己按提交时间排，界面上按名字找起来更快）。
pub(crate) fn parse_branch_list(stdout: &str) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut names: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .filter(|line| seen.insert(line.clone()))
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    names
}

/// 读当前分支和分支清单。空仓库（还没有提交）时 `symbolic-ref` 照样给出分支名，清单为空。
/// `running_turns` 由调用方给（读分支信息那一刻这个项目里有几个回合在跑）。
async fn read_info(dir: &Path, running_turns: usize) -> Result<GitBranchInfo, String> {
    let head = run_git(
        dir,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    let (current, detached) = if head.status.success() {
        (text(&head.stdout), false)
    } else {
        let hash = run_git(
            dir,
            &["rev-parse", "--short", "HEAD"],
            READ_TIMEOUT,
            READ_TIMED_OUT,
        )
        .await?;
        (text(&hash.stdout), true)
    };
    let list = run_git(
        dir,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    let branches = parse_branch_list(&text(&list.stdout))
        .into_iter()
        .map(|name| GitBranch {
            current: !detached && name == current,
            name,
        })
        .collect();
    Ok(GitBranchInfo {
        current,
        detached,
        branches,
        running_turns,
    })
}

/// 这个目录在不在 git 仓库里（工作树的命令也拿它判「是不是 git 项目」）；不在或没有 git → false。
pub(crate) async fn is_git_repo(dir: &Path) -> bool {
    matches!(
        run_git(
            dir,
            &["rev-parse", "--is-inside-work-tree"],
            READ_TIMEOUT,
            READ_TIMED_OUT,
        )
        .await,
        Ok(output) if output.status.success()
    )
}

/// 这个目录在不在 git 仓库里；不在（或没有 git）→ `None`。
async fn probe(dir: &Path) -> Result<Option<GitBranchInfo>, String> {
    match run_git(
        dir,
        &["rev-parse", "--is-inside-work-tree"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await
    {
        Ok(output) if output.status.success() => read_info(dir, 0).await.map(Some),
        // 不在工作树里（普通目录、或在 .git 里面）→ 不可用
        Ok(_) => Ok(None),
        Err(e) if e.starts_with(UNAVAILABLE_PREFIX) => Ok(None),
        Err(e) => Err(e),
    }
}

/// 项目目录：空的、不存在的都报错。
pub(crate) fn resolve_dir(project_path: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(project_path);
    if project_path.trim().is_empty() || !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    Ok(dir)
}

/// 这次 git 在哪个目录里跑（v0.10.1 需求2）：没传工作树 → 项目目录；传了 → 只认这个项目里
/// hub 建的工作树（`git_worktree::is_managed_under`），别处的目录不替前端去跑 git。
/// 传上来的工作树目录已经不在了 → 退回项目目录（徽标照常显示项目的分支，浮层里那一栏负责收拾）。
pub(crate) fn git_dir(project_dir: &Path, worktree_path: Option<&str>) -> Result<PathBuf, String> {
    let Some(worktree) = worktree_path.map(str::trim).filter(|path| !path.is_empty()) else {
        return Ok(project_dir.to_path_buf());
    };
    let worktree = Path::new(worktree);
    if crate::git_worktree::is_managed_under(project_dir, worktree) {
        if worktree.is_dir() {
            return Ok(worktree.to_path_buf());
        }
        return Ok(project_dir.to_path_buf());
    }
    Err(format!(
        "{OUTSIDE_PREFIX}传上来的工作树路径不是这个项目里 hub 建的：{}",
        worktree.display()
    ))
}

fn require_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("分支名不能为空".to_string());
    }
    Ok(name.to_string())
}

/// 当前分支、是不是游离 HEAD、本地分支清单、这个项目里有几个回合在跑。不是 git 仓库 / 没装 git → `None`。
/// `worktree_path`：这个会话在 hub 建的工作树里跑时传它的路径，git 在工作树里问。
#[tauri::command]
pub(crate) async fn git_branch_info(
    app: AppHandle,
    project_path: String,
    worktree_path: Option<String>,
) -> Result<Option<GitBranchInfo>, String> {
    let dir = resolve_dir(&project_path)?;
    let git = git_dir(&dir, worktree_path.as_deref())?;
    Ok(probe(&git).await?.map(|mut info| {
        info.running_turns = running_now(&app, &project_path);
        info
    }))
}

/// 切到已有的本地分支。被未提交改动挡住时把 git 的原话报上来。
#[tauri::command]
pub(crate) async fn git_branch_switch(
    app: AppHandle,
    project_path: String,
    worktree_path: Option<String>,
    name: String,
) -> Result<GitBranchInfo, String> {
    let dir = resolve_dir(&project_path)?;
    let git = git_dir(&dir, worktree_path.as_deref())?;
    refuse_while_running(&app, &dir)?;
    Ok(finished(switch_to(&git, &name).await?, &app, &project_path))
}

/// 新建分支并切过去。
#[tauri::command]
pub(crate) async fn git_branch_create(
    app: AppHandle,
    project_path: String,
    worktree_path: Option<String>,
    name: String,
) -> Result<GitBranchInfo, String> {
    let dir = resolve_dir(&project_path)?;
    let git = git_dir(&dir, worktree_path.as_deref())?;
    refuse_while_running(&app, &dir)?;
    Ok(finished(create_at(&git, &name).await?, &app, &project_path))
}

/// 「拉取更新」：只允许快进（`--ff-only`），不和远端分叉时悄悄生成合并提交。
#[tauri::command]
pub(crate) async fn git_branch_pull(
    app: AppHandle,
    project_path: String,
    worktree_path: Option<String>,
) -> Result<GitPullResult, String> {
    let dir = resolve_dir(&project_path)?;
    let git = git_dir(&dir, worktree_path.as_deref())?;
    refuse_while_running(&app, &dir)?;
    let mut result = pull_at(&git).await?;
    result.info = finished(result.info, &app, &project_path);
    Ok(result)
}

/// 写操作结束后按此刻的真值填「这个项目里有几个回合在跑」——切换最长可以跑 10 分钟、拉取 60 秒，
/// 这期间项目里起了回合（后台任务、别的标签）的话，前端拿返回值覆盖缓存，写死 0 会把置灰冲掉
/// （收口批二轮评审 P1-5）。
fn finished(mut info: GitBranchInfo, app: &AppHandle, project_path: &str) -> GitBranchInfo {
    info.running_turns = running_now(app, project_path);
    info
}

/// 切到已有的本地分支（闸已过）。被未提交改动挡住时把 git 的原话报上来。
async fn switch_to(dir: &Path, name: &str) -> Result<GitBranchInfo, String> {
    let name = require_name(name)?;
    let output = run_git(dir, &["switch", &name], SWITCH_TIMEOUT, SWITCH_TIMED_OUT).await?;
    if !output.status.success() {
        return Err(failed("切换分支", &output));
    }
    read_info(dir, 0).await
}

/// 新建分支并切过去（闸已过）。
async fn create_at(dir: &Path, name: &str) -> Result<GitBranchInfo, String> {
    let name = require_name(name)?;
    let output = run_git(
        dir,
        &["switch", "-c", &name],
        SWITCH_TIMEOUT,
        SWITCH_TIMED_OUT,
    )
    .await?;
    if !output.status.success() {
        return Err(failed("新建分支", &output));
    }
    read_info(dir, 0).await
}

/// 「拉取更新」（闸已过）。
async fn pull_at(dir: &Path) -> Result<GitPullResult, String> {
    let output = run_git(dir, &["pull", "--ff-only"], PULL_TIMEOUT, READ_TIMED_OUT).await?;
    if !output.status.success() {
        return Err(failed("拉取更新", &output));
    }
    let info = read_info(dir, 0).await?;
    Ok(GitPullResult {
        info,
        summary: text(&output.stdout),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime")
            .block_on(f)
    }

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

    /// 建一个带一次提交的临时仓库（主分支叫 main），再开一个 feature 分支并切回 main。
    fn temp_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args([
                    "-C",
                    dir.path().to_str().expect("utf8 path"),
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                ])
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
        git(&["branch", "feature/one"]);
        dir
    }

    #[test]
    fn branch_list_sorts_by_name_and_drops_blanks_and_duplicates() {
        assert_eq!(
            parse_branch_list("main\nFeature/two\n\nmain\n  feature/one  \n"),
            vec!["feature/one", "Feature/two", "main"]
        );
        assert!(parse_branch_list("").is_empty());
    }

    #[test]
    fn plain_directory_is_not_a_repo() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(block_on(probe(dir.path())), Ok(None));
    }

    #[test]
    fn repo_reports_current_and_branches() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let repo = temp_repo();
        let info = block_on(probe(repo.path()))
            .expect("probe")
            .expect("是仓库");
        assert_eq!(info.current, "main");
        assert!(!info.detached);
        assert_eq!(info.branches.len(), 2);
        assert_eq!(
            info.branches[0],
            GitBranch {
                name: "feature/one".to_string(),
                current: false
            }
        );
        assert_eq!(
            info.branches[1],
            GitBranch {
                name: "main".into(),
                current: true
            }
        );
    }

    #[test]
    fn switch_create_and_detached_head() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let repo = temp_repo();
        let dir = repo.path().to_path_buf();
        let switched = block_on(switch_to(&dir, "feature/one")).expect("switch");
        assert_eq!(switched.current, "feature/one");
        assert_eq!(switched.running_turns, 0);

        let created = block_on(create_at(&dir, "feature/two")).expect("create");
        assert_eq!(created.current, "feature/two");
        assert_eq!(created.branches.len(), 3);

        // 切到不存在的分支：把 git 的原话报上来
        let err = block_on(switch_to(&dir, "nope")).expect_err("should fail");
        assert!(err.contains("切换分支失败"), "{err}");

        // 游离 HEAD：current 是短哈希、detached = true
        let out = std::process::Command::new("git")
            .args([
                "-C",
                dir.to_str().expect("utf8 path"),
                "checkout",
                "--quiet",
                "--detach",
                "HEAD",
            ])
            .stdin(std::process::Stdio::null())
            .output()
            .expect("git checkout");
        assert!(out.status.success());
        let detached = block_on(probe(&dir)).expect("probe").expect("是仓库");
        assert!(detached.detached);
        assert!(!detached.current.is_empty());
        assert!(detached.branches.iter().all(|b| !b.current));
    }

    #[test]
    fn missing_directory_and_empty_name_are_rejected_before_git_runs() {
        assert!(resolve_dir("Z:/definitely/not/here").is_err());
        let repo = temp_repo();
        let err = block_on(switch_to(repo.path(), "  ")).expect_err("empty name");
        assert!(err.contains("分支名不能为空"), "{err}");
    }

    /// 收口批评审 R-C P1-2：按项目数「在跑的回合」——只认本项目的会话（编码后比，不分大小写）。
    #[test]
    fn running_turns_are_counted_per_project_case_insensitively() {
        let session = |project_encoded: &str| ActiveChatSession {
            session_id: String::new(),
            agent_id: String::new(),
            project_encoded: project_encoded.to_string(),
        };
        let sessions = vec![
            session("D--work-repo"),
            session("d--WORK-repo"),
            session("D--work-repo-2"),
            session("E--elsewhere"),
        ];
        assert_eq!(running_in_project(&sessions, "D:/work/repo"), 2);
        assert_eq!(running_in_project(&sessions, "E:\\elsewhere"), 1);
        assert_eq!(running_in_project(&sessions, "D:\\work\\other"), 0);
        assert!(running_in_project(&[], "D:/work/repo") == 0);
    }

    /// 收口批评审 R-C P1-1：切换分支的期限是分钟级，不是只读查询的 5 秒；到点的话要明说
    /// 「可能只切了一半」。
    #[test]
    fn switching_gets_a_minute_level_deadline_and_its_own_timeout_message() {
        assert!(
            SWITCH_TIMEOUT >= Duration::from_secs(60),
            "切换分支不能按 5 秒切"
        );
        assert!(SWITCH_TIMED_OUT.contains("只做了一半") && SWITCH_TIMED_OUT.contains("git status"));
        assert!(!READ_TIMED_OUT.contains("只做了一半"));
    }

    #[test]
    fn slow_git_is_cut_off_at_the_deadline() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let dir = tempfile::tempdir().expect("tempdir");
        // git 别名前缀 `!` = 起一个 shell 跑命令；让它卡住 30 秒，期限 1 秒
        #[cfg(target_os = "windows")]
        let slow = "!ping -n 30 127.0.0.1 >nul";
        #[cfg(not(target_os = "windows"))]
        let slow = "!sleep 30";
        let started = std::time::Instant::now();
        let err = block_on(run_git(
            dir.path(),
            &["-c", &format!("alias.slow={slow}"), "slow"],
            Duration::from_secs(1),
            SWITCH_TIMED_OUT,
        ))
        .expect_err("should time out");
        assert!(err.contains("切换分支超过 1 秒还没结束"), "{err}");
        assert!(err.contains("只做了一半"), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "超时后没有及时返回：{:?}",
            started.elapsed()
        );
    }

    /// 在某个目录里跑一次 git（测试搭建用；失败就带 stderr 中止）。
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

    /// 一个本地「远端」（裸仓库）加两份克隆：`up` 推新提交，`down` 用「拉取更新」取。
    /// 不碰网络，也不动用户的任何仓库。
    fn remote_and_clones(root: &Path) -> (PathBuf, PathBuf) {
        let origin = root.join("origin.git");
        std::fs::create_dir_all(&origin).expect("mkdir origin");
        git_in(&origin, &["init", "--quiet", "--bare"]);
        // 机器上的默认分支名可能是 master：让「远端」的头指向 main，克隆出来的跟踪关系才是 main → origin/main
        git_in(&origin, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed).expect("mkdir seed");
        git_in(&seed, &["init", "--quiet"]);
        git_in(&seed, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        std::fs::write(seed.join("a.txt"), "one\n").expect("write");
        git_in(&seed, &["add", "a.txt"]);
        git_in(&seed, &["commit", "--quiet", "-m", "init"]);
        git_in(
            &seed,
            &["remote", "add", "origin", origin.to_str().expect("utf8")],
        );
        git_in(&seed, &["push", "--quiet", "-u", "origin", "main"]);
        let up = root.join("up");
        let down = root.join("down");
        git_in(
            root,
            &["clone", "--quiet", origin.to_str().expect("utf8"), "up"],
        );
        git_in(
            root,
            &["clone", "--quiet", origin.to_str().expect("utf8"), "down"],
        );
        for clone in [&up, &down] {
            git_in(clone, &["switch", "--quiet", "main"]);
            git_in(
                clone,
                &["branch", "--quiet", "--set-upstream-to=origin/main", "main"],
            );
        }
        (up, down)
    }

    #[test]
    fn pull_fast_forwards_reports_already_up_to_date_and_refuses_to_merge() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let root = tempfile::tempdir().expect("tempdir");
        let (up, down) = remote_and_clones(root.path());
        let pull = || block_on(pull_at(&down));

        // 远端没有新东西
        let same = pull().expect("pull: up to date");
        assert_eq!(same.info.current, "main");
        assert_eq!(same.summary, "Already up to date.");

        // 远端前进了一个提交 → 快进，摘要带 git 的输出
        std::fs::write(up.join("b.txt"), "two\n").expect("write");
        git_in(&up, &["add", "b.txt"]);
        git_in(&up, &["commit", "--quiet", "-m", "two"]);
        git_in(&up, &["push", "--quiet", "origin", "main"]);
        let fast = pull().expect("pull: fast-forward");
        assert_eq!(fast.info.current, "main");
        assert!(fast.summary.contains("Fast-forward"), "{}", fast.summary);
        assert!(down.join("b.txt").is_file());

        // 两边各走一步 → 分叉了：只允许快进，报 git 的原话，不悄悄生成合并提交
        std::fs::write(up.join("c.txt"), "three\n").expect("write");
        git_in(&up, &["add", "c.txt"]);
        git_in(&up, &["commit", "--quiet", "-m", "three"]);
        git_in(&up, &["push", "--quiet", "origin", "main"]);
        std::fs::write(down.join("d.txt"), "four\n").expect("write");
        git_in(&down, &["add", "d.txt"]);
        git_in(&down, &["commit", "--quiet", "-m", "four"]);
        let err = pull().expect_err("diverged: must fail");
        assert!(err.contains("拉取更新失败"), "{err}");
        assert!(err.contains("fast-forward"), "{err}");
        assert!(!down.join("c.txt").is_file());
    }
}
