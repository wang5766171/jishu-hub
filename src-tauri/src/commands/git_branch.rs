//! v0.10.0 需求5 第 6 条：输入框「+」旁的 git 分支徽标（后端）。
//!
//! 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能，注意这是识别到当前项目是git项目才出现」。
//! 这里只做一件事：拿系统 git 的结果交给前端。不引 git 库（为几个查询去编译 libgit2 不值），前端不拼命令。
//!
//! - 起进程是阻塞 IO：走 tokio 进程 + 期限，不占主线程；超时杀掉整棵进程树。
//! - 不是 git 仓库、或机器上没有 git → `Ok(None)`（前端不画徽标），不算错误；超时、git 自己报错才是 `Err`。
//! - 一律不给交互（`GIT_TERMINAL_PROMPT=0`）：拉取时要凭据就按失败报，不挂在没人看的弹窗上。
//! - 只读查询带 `GIT_OPTIONAL_LOCKS=0`：git 不顺手刷新索引，不动用户工作区的状态。

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use serde::Serialize;

use crate::process_command::{extend_path_for_child_tokio, tokio_no_window};

/// 只读查询的期限。
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// 「拉取更新」走网络，给长一些。
const PULL_TIMEOUT: Duration = Duration::from_secs(60);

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
        .kill_on_drop(true);
    tokio_no_window(&mut cmd);
    extend_path_for_child_tokio(&mut cmd);
    cmd
}

/// 起不来的那一下单独标出来：机器上没有 git 时上层按「不可用」处理，不算错误。
const UNAVAILABLE_PREFIX: &str = "[git-unavailable] ";

async fn run_git(dir: &Path, args: &[&str], limit: Duration) -> Result<Output, String> {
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
            Err(format!(
                "git 超过 {} 秒仍未结束，已强制结束——多半是网络不通，或它在等人输入凭据。",
                limit.as_secs()
            ))
        }
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

/// git 失败时把它自己的话带出来（切分支被未提交改动挡住之类的原因在里面），不另编。
fn failed(what: &str, output: &Output) -> String {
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
async fn read_info(dir: &Path) -> Result<GitBranchInfo, String> {
    let head = run_git(
        dir,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        READ_TIMEOUT,
    )
    .await?;
    let (current, detached) = if head.status.success() {
        (text(&head.stdout), false)
    } else {
        let hash = run_git(dir, &["rev-parse", "--short", "HEAD"], READ_TIMEOUT).await?;
        (text(&hash.stdout), true)
    };
    let list = run_git(
        dir,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        READ_TIMEOUT,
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
    })
}

/// 这个目录在不在 git 仓库里；不在（或没有 git）→ `None`。
async fn probe(dir: &Path) -> Result<Option<GitBranchInfo>, String> {
    match run_git(dir, &["rev-parse", "--is-inside-work-tree"], READ_TIMEOUT).await {
        Ok(output) if output.status.success() => read_info(dir).await.map(Some),
        // 不在工作树里（普通目录、或在 .git 里面）→ 不可用
        Ok(_) => Ok(None),
        Err(e) if e.starts_with(UNAVAILABLE_PREFIX) => Ok(None),
        Err(e) => Err(e),
    }
}

fn resolve_dir(project_path: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(project_path);
    if project_path.trim().is_empty() || !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    Ok(dir)
}

fn require_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("分支名不能为空".to_string());
    }
    Ok(name.to_string())
}

/// 当前分支、是不是游离 HEAD、本地分支清单。不是 git 仓库 / 没装 git → `None`。
#[tauri::command]
pub(crate) async fn git_branch_info(project_path: String) -> Result<Option<GitBranchInfo>, String> {
    probe(&resolve_dir(&project_path)?).await
}

/// 切到已有的本地分支。被未提交改动挡住时把 git 的原话报上来。
#[tauri::command]
pub(crate) async fn git_branch_switch(
    project_path: String,
    name: String,
) -> Result<GitBranchInfo, String> {
    let dir = resolve_dir(&project_path)?;
    let name = require_name(&name)?;
    let output = run_git(&dir, &["switch", &name], READ_TIMEOUT).await?;
    if !output.status.success() {
        return Err(failed("切换分支", &output));
    }
    read_info(&dir).await
}

/// 新建分支并切过去。
#[tauri::command]
pub(crate) async fn git_branch_create(
    project_path: String,
    name: String,
) -> Result<GitBranchInfo, String> {
    let dir = resolve_dir(&project_path)?;
    let name = require_name(&name)?;
    let output = run_git(&dir, &["switch", "-c", &name], READ_TIMEOUT).await?;
    if !output.status.success() {
        return Err(failed("新建分支", &output));
    }
    read_info(&dir).await
}

/// 「拉取更新」：只允许快进（`--ff-only`），不和远端分叉时悄悄生成合并提交。
#[tauri::command]
pub(crate) async fn git_branch_pull(project_path: String) -> Result<GitPullResult, String> {
    let dir = resolve_dir(&project_path)?;
    let output = run_git(&dir, &["pull", "--ff-only"], PULL_TIMEOUT).await?;
    if !output.status.success() {
        return Err(failed("拉取更新", &output));
    }
    let info = read_info(&dir).await?;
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
        let switched = block_on(git_branch_switch(
            dir.to_str().expect("utf8 path").to_string(),
            "feature/one".to_string(),
        ))
        .expect("switch");
        assert_eq!(switched.current, "feature/one");

        let created = block_on(git_branch_create(
            dir.to_str().expect("utf8 path").to_string(),
            "feature/two".to_string(),
        ))
        .expect("create");
        assert_eq!(created.current, "feature/two");
        assert_eq!(created.branches.len(), 3);

        // 切到不存在的分支：把 git 的原话报上来
        let err = block_on(git_branch_switch(
            dir.to_str().expect("utf8 path").to_string(),
            "nope".to_string(),
        ))
        .expect_err("should fail");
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
        assert!(block_on(git_branch_info("Z:/definitely/not/here".to_string())).is_err());
        let repo = temp_repo();
        let err = block_on(git_branch_switch(
            repo.path().to_str().expect("utf8 path").to_string(),
            "  ".to_string(),
        ))
        .expect_err("empty name");
        assert!(err.contains("分支名不能为空"), "{err}");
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
        ))
        .expect_err("should time out");
        assert!(err.contains("仍未结束"), "{err}");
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
        git_in(&seed, &["remote", "add", "origin", origin.to_str().expect("utf8")]);
        git_in(&seed, &["push", "--quiet", "-u", "origin", "main"]);
        let up = root.join("up");
        let down = root.join("down");
        git_in(root, &["clone", "--quiet", origin.to_str().expect("utf8"), "up"]);
        git_in(root, &["clone", "--quiet", origin.to_str().expect("utf8"), "down"]);
        for clone in [&up, &down] {
            git_in(clone, &["switch", "--quiet", "main"]);
            git_in(clone, &["branch", "--quiet", "--set-upstream-to=origin/main", "main"]);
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
        let down_path = down.to_str().expect("utf8").to_string();

        // 远端没有新东西
        let same = block_on(git_branch_pull(down_path.clone())).expect("pull: up to date");
        assert_eq!(same.info.current, "main");
        assert_eq!(same.summary, "Already up to date.");

        // 远端前进了一个提交 → 快进，摘要带 git 的输出
        std::fs::write(up.join("b.txt"), "two\n").expect("write");
        git_in(&up, &["add", "b.txt"]);
        git_in(&up, &["commit", "--quiet", "-m", "two"]);
        git_in(&up, &["push", "--quiet", "origin", "main"]);
        let fast = block_on(git_branch_pull(down_path.clone())).expect("pull: fast-forward");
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
        let err = block_on(git_branch_pull(down_path)).expect_err("diverged: must fail");
        assert!(err.contains("拉取更新失败"), "{err}");
        assert!(err.contains("fast-forward"), "{err}");
        assert!(!down.join("c.txt").is_file());
    }
}
