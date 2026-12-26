//! v0.10.1 需求2 / v0.10.2 需求16：会话级 git 工作树（git 分支浮层最下面一栏「Worktree」）。
//!
//! 用户原话（v0.10.0 需求5 第 6 条）：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能」
//! ——参考图最下面一栏是「Worktree / 本次使用 Worktree」，v0.10.0 只做了分支部分，这一栏是本需求。
//!
//! v0.10.2 第二步起的话事框架（02 第 0 节）：开了 Worktree 模式**不建起始树**，对话起手在项目
//! 主目录里跑；要不要建树、建几棵、什么时候换，由智能体经工具定。v0.10.1 的「开关一打开就备
//! 一棵树给下一个新对话、发第一句话时领走」那套（standby / claim）已删——树由谁建就在谁名下。
//!
//! 分工（各家差异经 adapter 表达，共享层不按智能体身份分支）：
//! - **git 的事归本模块**：工作树建在哪（E5：`<项目>/.jishu-hub/worktrees/`）、怎么建 / 列 / 删、
//!   怎么从主目录的 git 状态里藏起来；
//! - **会话记录的事归智能体的 adapter**（[`WorktreeSessionAdapter`]）：一个会话在不在工作树里跑，
//!   看它自己的会话记录；让会话离开工作树，也是它改自己的记录。只有声明了
//!   `WORKTREE_SESSION` 能力位的智能体才有这一栏，也才会被发送入口带进工作树。
//!
//! 不设「会话 → 工作树」的登记表：两头的真相都在各自的工具里，现问现得——
//! - 有哪些工作树：项目目录下 `.jishu-hub/worktrees/` 里、且确实是本仓库工作树的子目录；
//! - 某个会话用哪个工作树：它自己的会话记录（记录里记着的工作目录），加上 hub 侧记的换树
//!   目的地（`session_worktrees`，「进入」记下的那棵）；
//! - 哪些树是「这个会话名下的」：靠名字——工具建树的默认名字带会话短号（`wt-<短号>-<序号>`，
//!   [`session_tree_prefix`]），谁的树归谁。
//!
//! 测试一律在临时 git 仓库里做（`tests`），不碰任何真实项目；git 的调用口径和分支徽标同一套
//!（`commands::git_branch::run_git`：不给交互、不占主线程、超时杀整棵进程树）。

use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(test)]
use std::time::Instant;

use serde::Serialize;

use crate::agent::{AgentCapabilities, AgentRegistry, WorktreeSession, WorktreeSessionAdapter};
use crate::commands::git_branch::{failed, run_git, READ_TIMED_OUT, READ_TIMEOUT};

/// 工作树在项目里的位置（E5：`<项目>/.jishu-hub/worktrees/`）。
const WORKTREE_PARENT: &str = ".jishu-hub";
const WORKTREE_DIR: &str = "worktrees";
/// 写进 `.git/info/exclude` 的那一行：有前导斜杠 = 只管仓库根下的这一层（不改用户的 `.gitignore`）。
const EXCLUDE_LINE: &str = "/.jishu-hub/worktrees/";

/// 结构化错误前缀（前端按前缀判断、换成界面语言的说明）：工作树里有没提交的改动，没有删。
pub(crate) const DIRTY_PREFIX: &str = "[worktree_dirty] ";
/// v0.10.3 需求32：要删的树超过删除阈值（文件数 / 大小 / 深度）——没有自动删，等用户确认后再清。
pub(crate) const REVIEW_PREFIX: &str = "[worktree_review] ";
/// 结构化错误前缀：这个对话已经开始（有会话记录），不能再改用工作树。
pub(crate) const STARTED_PREFIX: &str = "[worktree_started] ";
/// 结构化错误前缀：这家智能体不支持会话级工作树（界面本不该画那一栏）。
pub(crate) const UNSUPPORTED_PREFIX: &str = "[worktree_unsupported] ";

/// 建工作树超时后的话（期限口径同切分支：分钟级）。
pub(crate) const ADD_TIMED_OUT: &str =
    "建工作树超过 {secs} 秒还没结束，已强制结束。可以先在终端里用 \
git worktree list 看一眼有没有建到一半的，再决定要不要重试。";
/// 删工作树超时后的话：明说可能只删了一半。
pub(crate) const REMOVE_TIMED_OUT: &str =
    "删工作树超过 {secs} 秒还没结束，已强制结束。可能只删了一半：\
请先看一眼这个目录还在不在。";

/// hub 建的一个工作树。字段名跨端原样序列化（前端 `GitWorktree` 同名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktree {
    /// 绝对路径。
    pub path: String,
    /// 工作树所在的分支；游离 HEAD 时是 `None`。
    pub branch: Option<String>,
}

/// hub 建的工作树都放在项目的这个目录下。
pub(crate) fn managed_root(project_path: &Path) -> PathBuf {
    project_path.join(WORKTREE_PARENT).join(WORKTREE_DIR)
}

fn is_managed_root(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name == WORKTREE_DIR)
        && path
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|name| name == WORKTREE_PARENT)
}

/// 这个路径是不是「某个项目里 hub 建的工作树」：形如 `<…>/.jishu-hub/worktrees/<名字>`。
pub(crate) fn is_managed_path(path: &Path) -> bool {
    path.parent().is_some_and(is_managed_root)
}

/// hub 建的工作树所属的项目（去掉结尾的 `.jishu-hub/worktrees/<名字>`）。不是那一种形状 → None。
pub(crate) fn project_of_managed(worktree: &Path) -> Option<PathBuf> {
    is_managed_path(worktree)
        .then(|| worktree.ancestors().nth(3))
        .flatten()
        .map(Path::to_path_buf)
}

/// 路径的比较键：大小写（Windows）、斜杠方向、结尾的斜杠不算差别。同一个文件，引擎记下来的写法
/// 和 hub 拼出来的写法未必逐字一样（盘符大小写、斜杠），所以一律比这个键，不比字符串。
pub(crate) fn path_key(path: &str) -> String {
    let text = path.replace('\\', "/");
    let trimmed = text.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn same_path(a: &str, b: &str) -> bool {
    path_key(a) == path_key(b)
}

/// 这个工作树路径是不是**这个项目里** hub 建的（前端随命令传上来的工作树路径只认这一种）。
pub(crate) fn is_managed_under(project_path: &Path, worktree_path: &Path) -> bool {
    is_managed_path(worktree_path)
        && worktree_path.parent().is_some_and(|root| {
            same_path(
                &root.to_string_lossy(),
                &managed_root(project_path).to_string_lossy(),
            )
        })
}

/// 这个智能体的「工作树会话」角色：没声明能力位 / 没实现 → None（这家智能体和工作树无关）。
pub(crate) fn role_of<'a>(
    registry: &'a AgentRegistry,
    agent_id: &str,
) -> Option<&'a dyn WorktreeSessionAdapter> {
    let agent = registry.get(agent_id)?;
    if !agent
        .capabilities()
        .contains(AgentCapabilities::WORKTREE_SESSION)
    {
        return None;
    }
    agent.as_worktree_sessions()
}

// ── git：列 / 建 / 删 / 藏 ──

/// 仓库的公共目录（`.git`；工作树是同一个仓库的另一个检出，公共目录相同）。git 给的可能是相对
/// 路径，按它所在的那个目录补全。
async fn common_dir(dir: &Path) -> Result<PathBuf, String> {
    let output = run_git(
        dir,
        &["rev-parse", "--git-common-dir"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    if !output.status.success() {
        return Err(failed("读取仓库信息", &output));
    }
    let text = crate::commands::git_branch::text(&output.stdout);
    let common = Path::new(&text);
    Ok(if common.is_absolute() {
        common.to_path_buf()
    } else {
        dir.join(common)
    })
}

/// 这个目录当前在哪条分支上；游离 HEAD → `None`。任务步骤备树时也用它读「主检出所在的分支」
/// （v0.10.2 需求16 的集成分支）。
pub(crate) async fn current_branch(dir: &Path) -> Result<Option<String>, String> {
    let head = run_git(
        dir,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    if head.status.success() {
        return Ok(Some(crate::commands::git_branch::text(&head.stdout)));
    }
    // 游离 HEAD：`rev-parse --short HEAD` 有结果才算（没有 = 连提交都没有，不是工作树）
    let hash = run_git(
        dir,
        &["rev-parse", "--short", "HEAD"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    if hash.status.success() {
        Ok(None)
    } else {
        Err(failed("读取工作树的分支", &hash))
    }
}

/// 项目里 hub 建的工作树（`<项目>/.jishu-hub/worktrees/` 下的子目录，且确实是**这个仓库**的工作树），
/// 按建的先后排（目录的创建时间；读不到创建时间的文件系统退回修改时间）。目录不存在 → 空
/// （绝大多数项目都是这样，一个 git 进程都不用起）。放在那个目录下、但不是这个仓库的工作树的
/// 东西不列——列出来的才可能被 hub 删，别人的东西不碰。
pub(crate) async fn list_managed(project_path: &Path) -> Result<Vec<GitWorktree>, String> {
    let root = managed_root(project_path);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let mut stamped: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .filter_map(|path| {
            let meta = std::fs::metadata(&path).ok()?;
            let at = meta.created().or_else(|_| meta.modified()).ok()?;
            Some((at, path))
        })
        .collect();
    stamped.sort();
    let paths: Vec<PathBuf> = stamped.into_iter().map(|(_, path)| path).collect();
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let home = common_dir(project_path).await?;
    let mut worktrees = Vec::new();
    for path in paths {
        // 读不出公共目录（空目录、别的东西）→ 不是工作树，跳过
        let Ok(common) = common_dir(&path).await else {
            continue;
        };
        if !same_path(&common.to_string_lossy(), &home.to_string_lossy()) {
            continue;
        }
        let Ok(branch) = current_branch(&path).await else {
            continue;
        };
        worktrees.push(GitWorktree {
            path: path.to_string_lossy().to_string(),
            branch,
        });
    }
    Ok(worktrees)
}

/// 这个工作树此刻的样子：路径和它所在的分支（游离 HEAD → `None`）。读不出分支（已经不是工作树了）
/// → 报错。
pub(crate) async fn describe(worktree_path: &Path) -> Result<GitWorktree, String> {
    Ok(GitWorktree {
        path: worktree_path.to_string_lossy().to_string(),
        branch: current_branch(worktree_path).await?,
    })
}

/// 测试支持：v0.10.2 第二步起生产路径都走 [`add_named`]（带名字和基点），随机名这一套只剩
/// git 行为的用例在用（撞名换名重试、超时截断）。
#[cfg(test)]
fn fresh_name() -> String {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    format!("wt-{stamp}-{}", &suffix[..4])
}

/// 建工作树最多试几个名字（撞名就换下一个；连续撞满说明有别的东西在批量占名，回一句人话）。
#[cfg(test)]
const ADD_ATTEMPTS: usize = 3;

/// 建一个新工作树：新分支（名字和工作树目录同名，`wt-<日期>-<时分秒>-<四位随机>`）从当前的 HEAD 拉，
/// 主目录一条文件不动。名字撞上了（分支或目录已经在）就换一个再试——撞名按文件系统和 rev-parse
/// 的退出码判（评审 C10 / P2-10），**不认 git 的原话**：git 的输出语言随用户环境变，原话只进
/// 错误说明。别的原因原样报（空仓库「invalid reference: HEAD」之类）。
#[cfg(test)]
pub(crate) async fn add(
    project_path: &Path,
    limit: Duration,
    timed_out: &str,
) -> Result<GitWorktree, String> {
    let names: Vec<String> = (0..ADD_ATTEMPTS).map(|_| fresh_name()).collect();
    add_with_names(project_path, limit, timed_out, &names).await
}

/// [`add`] 的本体：按给定的名字挨个试（测试用例用同一个入口塞固定的名字）。
#[cfg(test)]
async fn add_with_names(
    project_path: &Path,
    limit: Duration,
    timed_out: &str,
    names: &[String],
) -> Result<GitWorktree, String> {
    let root = managed_root(project_path);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("建不了放工作树的目录（{}）：{e}", root.display()))?;
    let mut last = String::new();
    for name in names {
        let path = root.join(name);
        let output = run_git(
            project_path,
            &[
                "worktree",
                "add",
                "-b",
                name,
                &path.to_string_lossy(),
                "HEAD",
            ],
            limit,
            timed_out,
        )
        .await?;
        if output.status.success() {
            return Ok(GitWorktree {
                path: path.to_string_lossy().to_string(),
                branch: current_branch(&path).await?.or(Some(name.clone())),
            });
        }
        last = failed("启用工作树", &output);
        // 撞名（同名分支或目录已经在）：按文件系统和 rev-parse 的退出码判（评审 C10）
        let collided = path.exists() || branch_exists(project_path, name).await.unwrap_or(false);
        if !collided {
            return Err(last);
        }
    }
    Err(format!(
        "建工作树连着 {} 个名字都撞上已有的分支或目录（最后一次：{last}）。请稍后再试；还不行就在终端里用 git worktree list 和 git branch 看一眼。",
        names.len()
    ))
}

/// 这个仓库里有没有这条本地分支——按 rev-parse 的退出码判，不看输出（评审 C10）。
async fn branch_exists(project_path: &Path, name: &str) -> Result<bool, String> {
    let output = run_git(
        project_path,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{name}"),
        ],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    Ok(output.status.success())
}

/// 这个目录是不是**这个仓库**已备好的工作树：是 → 它的描述（分支读不到按 `name` 报），
/// 不是（目录不在 / 不属于这个仓库 / git 读不了）→ `None`。`add_named` 复用树时判它。
async fn existing_of(project_path: &Path, path: &Path, name: &str) -> Option<GitWorktree> {
    if !path.is_dir() {
        return None;
    }
    let home = common_dir(project_path).await.ok()?;
    let common = common_dir(path).await.ok()?;
    if !same_path(&common.to_string_lossy(), &home.to_string_lossy()) {
        return None;
    }
    Some(GitWorktree {
        path: path.to_string_lossy().to_string(),
        branch: current_branch(path)
            .await
            .ok()
            .flatten()
            .or(Some(name.to_string())),
    })
}

/// 给任务的步骤备一棵**指名**的工作树（v0.10.2 需求16：目录和分支都用给定的名字，从给定的基点拉；
/// 会话那一栏的 [`add`] 是它的「随机名 + 当前 HEAD」特例）。路径已经在（树备好了）→ 原样返回——
/// 重派、恢复、重试复用同一棵；同名分支在而目录不在（上一轮备的树被收掉了）→ 检出既有分支重建，
/// 树上是上一轮留下的提交。并发的同名备树（共用组的两步同时派发）谁先建成都算数，输的那个
/// 复用赢的那个的树。别的失败原样报。
pub(crate) async fn add_named(
    project_path: &Path,
    name: &str,
    base: &str,
    limit: Duration,
    timed_out: &str,
) -> Result<GitWorktree, String> {
    let root = managed_root(project_path);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("建不了放工作树的目录（{}）：{e}", root.display()))?;
    let path = root.join(name);
    if let Some(existing) = existing_of(project_path, &path, name).await {
        return Ok(existing);
    }
    if path.is_dir() {
        return Err(format!(
            "建不了工作树 {}：目录已经在，但不是这个仓库的工作树",
            path.display()
        ));
    }
    let created = run_git(
        project_path,
        &["worktree", "add", "-b", name, &path.to_string_lossy(), base],
        limit,
        timed_out,
    )
    .await?;
    if created.status.success() {
        return Ok(GitWorktree {
            path: path.to_string_lossy().to_string(),
            branch: Some(name.to_string()),
        });
    }
    // 输了并发的同名备树：目录是别的那一轮刚建出来的 → 按备好了复用。
    if let Some(existing) = existing_of(project_path, &path, name).await {
        return Ok(existing);
    }
    if branch_exists(project_path, name).await.unwrap_or(false) {
        let checkout = run_git(
            project_path,
            &["worktree", "add", &path.to_string_lossy(), name],
            limit,
            timed_out,
        )
        .await?;
        if checkout.status.success() {
            return Ok(GitWorktree {
                path: path.to_string_lossy().to_string(),
                branch: Some(name.to_string()),
            });
        }
        if let Some(existing) = existing_of(project_path, &path, name).await {
            return Ok(existing);
        }
        return Err(failed("启用工作树", &checkout));
    }
    Err(failed("启用工作树", &created))
}

/// 这个目录此刻检出的提交（任务步骤备树时记「从哪个提交拉的」，v0.10.2 需求16）。
pub(crate) async fn head_commit(dir: &Path) -> Result<String, String> {
    let output = run_git(dir, &["rev-parse", "HEAD"], READ_TIMEOUT, READ_TIMED_OUT).await?;
    if !output.status.success() {
        return Err(failed("读取工作树的提交", &output));
    }
    Ok(crate::commands::git_branch::text(&output.stdout))
}

/// 一条分支有没有已经并进另一条（任务完成 / 安排下一批时清树，判「已合并」；v0.10.2 需求16）。
pub(crate) async fn branch_merged(
    project_path: &Path,
    branch: &str,
    into: &str,
) -> Result<bool, String> {
    let output = run_git(
        project_path,
        &["merge-base", "--is-ancestor", branch, into],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    Ok(output.status.success())
}

/// 工作树里有没有没提交 / 没跟踪的东西。和 git 自己删工作树前的检查同一条命令，口径一致。
pub(crate) async fn is_dirty(worktree_path: &Path) -> Result<bool, String> {
    let output = run_git(
        worktree_path,
        &["status", "--porcelain", "--ignore-submodules=none"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    if !output.status.success() {
        return Err(failed("查看工作树的状态", &output));
    }
    Ok(!output.stdout.is_empty())
}

/// 删掉一个工作树：只删检出目录，分支和它上面的提交都留着。
/// 里面有没提交 / 没跟踪的文件时挡下来，回 `[worktree_dirty]`，工作树原样留着。目录已经不在了、或者
/// 已经不是（能用的）工作树了（有人在终端里动过）算删掉——判据一律按退出码 / 文件系统（评审 C10 /
/// P2-10），**不认 git 的原话**：git 的输出语言随用户环境变，原话只进错误说明。
///
/// 删目录只走 [`crate::safe_delete`]（范围 / 阈值 / 去向 / 审计的单一入口，v0.10.3 需求32）：允许根钉死在
/// `<项目>/.jishu-hub/worktrees`，树里的链接（目录联接 / 符号链接）只删链接本身、绝不进入目标——
/// `git worktree remove` 会穿过目录联接把链接外面的东西清空（2026-12-26 的事故就是这么来的），不再用它删；
/// 去向默认回收站；超过阈值回 `[worktree_review]`。目录移走以后 `git worktree prune` 清掉 git 那边的登记。
/// 用户点的路径走命令层的 `remove_worktree_targets_with`；任务收场走 [`remove_as`] 带任务号（审计进时间线）；
/// 这一个是两条路径的缺省版（用户发起、不带确认），测试里用。
#[cfg(test)]
pub(crate) async fn remove(
    project_path: &Path,
    worktree_path: &Path,
    limit: Duration,
    timed_out: &str,
) -> Result<(), String> {
    remove_as(
        project_path,
        worktree_path,
        crate::safe_delete::DeleteOrigin::user("工作树清理"),
        false,
        limit,
        timed_out,
    )
    .await
}

/// [`remove`] 的全参版：发起方（审计里记谁删的）、用户是否已经确认过超阈值的那一次。
pub(crate) async fn remove_as(
    project_path: &Path,
    worktree_path: &Path,
    origin: crate::safe_delete::DeleteOrigin,
    review_confirmed: bool,
    limit: Duration,
    timed_out: &str,
) -> Result<(), String> {
    if !worktree_path.exists() {
        return Ok(());
    }
    // 已经不是这个仓库的工作树（`.git` 链接被删、被 prune、整个换成了别的东西）：按「删掉」算
    let home = common_dir(project_path).await?;
    let still_a_worktree = match common_dir(worktree_path).await {
        Ok(common) => same_path(&common.to_string_lossy(), &home.to_string_lossy()),
        // 公共目录读不出来：不是能用的工作树
        Err(_) => false,
    };
    if !still_a_worktree {
        return Ok(());
    }
    if is_dirty(worktree_path).await? {
        return Err(format!("{DIRTY_PREFIX}{}", worktree_path.display()));
    }
    let roots = [managed_root(project_path)];
    let mut opts = crate::safe_delete::DeleteOptions::new(&roots, origin);
    opts.review_confirmed = review_confirmed;
    let path = worktree_path.to_path_buf();
    // 删目录是同步 IO（数树、移进回收站）：放阻塞线程池，别卡异步运行时
    let outcome = tauri::async_runtime::spawn_blocking(move || crate::safe_delete::delete(&path, &opts))
        .await
        .map_err(|e| format!("删工作树没跑完：{e}"))?;
    match outcome {
        crate::safe_delete::Outcome::NotFound => Ok(()),
        crate::safe_delete::Outcome::Deleted(_) => {
            // 目录已经移走：清 git 那边的登记（prune 只动登记、不碰文件；清不掉不影响结果——
            // 目录不在了列表里就不会再有它，下次再 prune）
            let out = run_git(project_path, &["worktree", "prune"], limit, timed_out).await?;
            if !out.status.success() {
                log::warn!(
                    "[git-worktree] 工作树目录已删、git 的登记没清掉：{}",
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
            Ok(())
        }
        crate::safe_delete::Outcome::NeedsReview(review) => Err(format!("{REVIEW_PREFIX}{}", review.describe())),
        crate::safe_delete::Outcome::Rejected(rejection) => Err(format!("没删掉——{}", rejection.describe())),
    }
}

/// 把工作树的目录写进仓库的 `.git/info/exclude`（不改用户的 `.gitignore`）：工作树建在项目的
/// 目录里面，不写的话主目录的 git 状态里会多出一块。幂等——已经有这一行就什么都不写。
///
/// 读取失败**不当空文件**（评审 R1-07 / P1-3）：只有文件不存在才当「空的」；别的读错误——
/// 最常见的是文件不是 UTF-8（旧编辑器存成 GBK）——原样报错、一个字节不动，用户的忽略规则
/// 不能被「只有 hub 这一行」的整份覆盖清掉。
pub(crate) async fn ensure_excluded(project_path: &Path) -> Result<(), String> {
    let common = common_dir(project_path).await?;
    let info = common.join("info");
    std::fs::create_dir_all(&info).map_err(|e| format!("建不了 {}：{e}", info.display()))?;
    let exclude = info.join("exclude");
    let current = match std::fs::read(&exclude) {
        Ok(bytes) => String::from_utf8(bytes).map_err(|_| {
            format!(
                "{} 不是 UTF-8 编码，读不出来；没有动这个文件。工作树的目录因此没能从 git 状态里藏起来：请把它转成 UTF-8（或删掉重建）后再打开一次开关。",
                exclude.display()
            )
        })?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            return Err(format!(
                "读不了 {}：{e}；没有动这个文件，请稍后再试。",
                exclude.display()
            ))
        }
    };
    if current.lines().any(|line| line.trim() == EXCLUDE_LINE) {
        return Ok(());
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(EXCLUDE_LINE);
    next.push('\n');
    crate::util::atomic_write(&exclude, next.as_bytes())
        .map_err(|e| format!("写不了 {}：{e}", exclude.display()))
}

// ── 会话名下的一组树（v0.10.2 需求16 第二步：不再有「下一个新对话」领树，谁的树靠名字认）──

/// 会话短号：会话号开头到第一个「-」为止的那一段（pi 的会话号是 8 位十六进制打头）。
/// 工具建树的默认名字带着它（`wt-<短号>-<序号>`），谁的树就归谁——一组树的归属全靠这个
/// 名字约定（02 第 5 节：不建登记表，树、会话记录、子代理登记三处现问现得）。
pub(crate) fn session_short_id(session_id: &str) -> String {
    let head = session_id.split('-').next().unwrap_or("").trim();
    if head.is_empty() {
        "x".to_string()
    } else {
        head.to_string()
    }
}

/// 这个会话的树在名字上的前缀（`wt-<短号>-`）。
pub(crate) fn session_tree_prefix(session_id: &str) -> String {
    format!("wt-{}-", session_short_id(session_id))
}

/// 这个会话名下的树：名字带它的短号的那一些（按建的先后）。别的会话的树不在这一组里；
/// 它此刻正待着、但名字没带短号的那一棵由调用方（`commands::git_worktree`）并进来。
pub(crate) async fn trees_of_session(
    project_path: &Path,
    session_id: &str,
) -> Result<Vec<GitWorktree>, String> {
    let prefix = session_tree_prefix(session_id);
    Ok(list_managed(project_path)
        .await?
        .into_iter()
        .filter(|tree| tree_name_of(&tree.path).is_some_and(|name| name.starts_with(&prefix)))
        .collect())
}

/// 工作树目录的名字（建树时定的那一个）；取不到 → `None`。
pub(crate) fn tree_name_of(path: &str) -> Option<&str> {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
}

/// 工具建树的默认名字（`wt-<短号>-<最小空号>`）：目录和分支都没被占的那个号。
pub(crate) async fn next_default_tree_name(
    project_path: &Path,
    session_id: &str,
) -> Result<String, String> {
    let prefix = session_tree_prefix(session_id);
    let taken: Vec<String> = list_managed(project_path)
        .await?
        .iter()
        .filter_map(|tree| tree_name_of(&tree.path).map(str::to_string))
        .collect();
    let mut n = 1usize;
    loop {
        let name = format!("{prefix}{n}");
        if !taken.contains(&name) && !branch_exists(project_path, &name).await.unwrap_or(false) {
            return Ok(name);
        }
        n += 1;
    }
}

/// 每个会话一把「默认名建树」的串行锁：同一拍并行到达的两个不带名字的 create（引擎并行执行
/// 同一条消息里的多个工具调用）会各自只读现状地算号，算出同一个号；[`add_named`] 对同名目录又按
/// 「复用」返回——一拍两次 create 只建出一棵、两次回话一模一样。把这把锁拿住再做「算号 + 建树」，
/// 成为一个不可分割的步骤。不同会话的默认名前缀不同，互不抢号，不共用一把锁。
static SESSION_DEFAULT_CREATES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
> = std::sync::OnceLock::new();

fn session_default_create_lock(session_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let map = SESSION_DEFAULT_CREATES.get_or_init(Default::default);
    let mut entries = map.lock().unwrap_or_else(|e| e.into_inner());
    // 没人拿着的（Arc 只剩映射里这一份）顺手收走，映射不随会话数涨。
    entries.retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
    entries
        .entry(session_id.to_string())
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::const_new(())))
        .clone()
}

/// 不带名字的 create：**串行**做完「算默认号 + 建树」，返回建好的树和用掉的名字。同一拍并行的
/// 两次调用各自建出 `-1`、`-2` 两棵；带自定义名字的 create 不走这里——同名复用是那条路的语义
/// （任务侧共用组的两步同时派发就靠它）。
pub(crate) async fn add_default_for_session(
    project_path: &Path,
    session_id: &str,
    base: &str,
    limit: Duration,
    timed_out: &str,
) -> Result<(GitWorktree, String), String> {
    let lock = session_default_create_lock(session_id);
    let _serial = lock.lock().await;
    let name = next_default_tree_name(project_path, session_id).await?;
    let tree = add_named(project_path, &name, base, limit, timed_out).await?;
    Ok((tree, name))
}

/// 智能体给树起的名字收进目录名该有的样子：只留字母、数字、`.`、`_`、`-`，别的都换成 `-`，
/// 收完是空的换 `tree`。名字里混进路径分隔符之类的东西会建出（或撞上）别处的目录。
pub(crate) fn sanitize_tree_name(given: &str) -> String {
    let cleaned: String = given
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "tree".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 子代理的工作树（v0.10.2 需求16 第三步，D8 / E24）：开了模式的会话派子代理时，pi-subagents
/// 按 hub 注入的根目录把树建在 `<hub 数据目录>/worktrees/…/pi-worktree-<runId>-<序号>`（分支带
/// `pi-subagents/` 前缀，跑完默认留着）。第二层叫什么不由我们定——在主目录里派的那层是仓库的
/// 目录名，在树 B 里派的那层是 B 的目录名——所以按项目的 `git worktree list` 认：路径在 hub
/// 那个根目录下面、叶子以 `pi-worktree-` 开头的都算（清单里的就确实是这个仓库的工作树）。
/// 列进浮层给人看；hub 不清理它们（pi-subagents 自己管），删也不经 hub。
pub(crate) async fn subagent_trees(project_path: &Path) -> Result<Vec<GitWorktree>, String> {
    let root_key = path_key(
        &crate::agent::manifest::hub_home()
            .join("worktrees")
            .to_string_lossy(),
    );
    let listed = run_git(
        project_path,
        &["worktree", "list", "--porcelain"],
        READ_TIMEOUT,
        READ_TIMED_OUT,
    )
    .await?;
    if !listed.status.success() {
        return Err(failed("列出工作树", &listed));
    }
    let mut paths: Vec<PathBuf> = crate::commands::git_branch::text(&listed.stdout)
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        // porcelain 对带特殊字符的路径加引号（和 e2e 那边同一处理）
        .map(|raw| raw.trim_matches('"'))
        .map(PathBuf::from)
        .filter(|path| {
            path_key(&path.to_string_lossy()).starts_with(&format!("{root_key}/"))
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("pi-worktree-"))
        })
        .collect();
    paths.sort();
    let mut trees = Vec::new();
    for path in paths {
        // porcelain 清单已经说它是这个仓库的工作树；分支读不出来（正好被人删了半截）就跳过。
        let Ok(branch) = current_branch(&path).await else {
            continue;
        };
        trees.push(GitWorktree {
            path: path.to_string_lossy().to_string(),
            branch,
        });
    }
    Ok(trees)
}

// ── 会话这一头 ──

/// 一个会话此刻和工作树的关系。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SessionWorktree {
    /// 不在工作树里（也从没在过，或者记录里没有这个会话）：进程在项目目录里跑。
    Main,
    /// 在这个工作树里跑，工作树还在。
    Live(String),
    /// 记录里说它在这个工作树里，可是目录已经不在了（有人在终端里删掉了）。
    Lost(WorktreeSession),
}

/// 这个会话此刻在不在工作树里跑——问它自己的会话记录。`role` 是这家智能体的角色；没有 → 不在。
/// 记录里还没有这个会话（引擎的会话头没落盘——新对话第一句发出后的头几秒）→ 不在：会话头
/// 落盘前的那几秒由 hub 侧的换树目的地兜着（`session_worktrees::tree_override`，
/// `chat::session_worktree_dir` 先问它）。
pub(crate) fn session_worktree(
    role: Option<&dyn WorktreeSessionAdapter>,
    project_path: &str,
    session_id: &str,
) -> SessionWorktree {
    let Some(role) = role else {
        return SessionWorktree::Main;
    };
    match role.session_worktree(session_id, project_path) {
        None => SessionWorktree::Main,
        Some(session) => {
            if Path::new(&session.worktree_path).is_dir() {
                SessionWorktree::Live(session.worktree_path)
            } else {
                SessionWorktree::Lost(session)
            }
        }
    }
}

/// 用着这个工作树的会话（这个会话自己，加上从它分叉出来、记录里也指向同一个工作树的那一些）。
pub(crate) fn sessions_using<'a>(
    role: &'a dyn WorktreeSessionAdapter,
    project_path: &str,
    worktree_path: &str,
) -> Vec<WorktreeSession> {
    role.sessions_in_worktrees(project_path)
        .into_iter()
        .filter(|session| same_path(&session.worktree_path, worktree_path))
        .collect()
}

/// 让这些会话回到主目录（改它们各自的记录）。调用方先叫它们的引擎退出。
/// 有一条改不了就停在那里报错——已经改好的那几条留在主目录，不妨碍再试一次。
pub(crate) fn release_sessions(
    role: &dyn WorktreeSessionAdapter,
    project_path: &str,
    sessions: &[WorktreeSession],
) -> Result<(), String> {
    for session in sessions {
        role.release_worktree_session(session, project_path)?;
    }
    Ok(())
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

    /// `git worktree list` 里有没有这个目录（验收口径：列出来 / 不再列出）。
    fn worktree_list_has(repo: &Path, worktree: &str) -> bool {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["worktree", "list"])
            .stdin(std::process::Stdio::null())
            .output()
            .expect("git worktree list");
        path_key(&String::from_utf8_lossy(&out.stdout)).contains(&path_key(worktree))
    }

    /// 测试用的角色：只记「哪些会话在哪个工作树里」，离开 = 从表里删。
    #[derive(Default)]
    struct FakeRole(std::sync::Mutex<Vec<WorktreeSession>>);

    impl FakeRole {
        fn bind(&self, session_id: &str, worktree_path: &str) {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(WorktreeSession {
                    session_id: session_id.to_string(),
                    worktree_path: worktree_path.to_string(),
                });
        }
    }

    impl WorktreeSessionAdapter for FakeRole {
        fn session_worktree(
            &self,
            session_id: &str,
            _project_path: &str,
        ) -> Option<WorktreeSession> {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|session| session.session_id == session_id)
                .cloned()
        }
        fn sessions_in_worktrees(&self, _project_path: &str) -> Vec<WorktreeSession> {
            self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
        fn release_worktree_session(
            &self,
            session: &WorktreeSession,
            _project_path: &str,
        ) -> Result<(), String> {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|known| known.session_id != session.session_id);
            Ok(())
        }
        fn worktree_command(
            &self,
            command: crate::agent::AcpCommandSpec,
            _project_path: &str,
            _worktree_path: &str,
        ) -> crate::agent::AcpCommandSpec {
            command
        }
    }

    /// 路径判定的几条：只认 `<…>/.jishu-hub/worktrees/<名字>` 这一种形状。
    #[test]
    fn managed_paths_are_recognized_by_shape() {
        let project = Path::new("/work/app");
        let root = managed_root(project);
        assert!(root.ends_with(".jishu-hub/worktrees"), "{}", root.display());
        let worktree = root.join("wt-x");
        assert!(is_managed_path(&worktree));
        assert!(is_managed_under(project, &worktree));
        // 斜杠方向不算差别；大小写只在 Windows 上不算（别的平台区分大小写）
        assert!(is_managed_under(
            project,
            Path::new("/work/app/.jishu-hub/worktrees/wt-x")
        ));
        if cfg!(windows) {
            assert!(is_managed_under(
                Path::new("/WORK/app"),
                Path::new("/work/app/.jishu-hub/worktrees/wt-x")
            ));
            assert_eq!(path_key("D:\\A\\b\\"), path_key("d:/a/b"));
        } else {
            assert_eq!(path_key("/a/b/"), path_key("/a/b"));
            assert!(!same_path("/work/App", "/work/app"));
        }
        assert!(!is_managed_path(&root));
        assert!(!is_managed_path(project));
        assert!(!is_managed_path(
            &project.join(".jishu-hub").join("other").join("x")
        ));
        assert!(!is_managed_path(&project.join("worktrees").join("x")));
        // 别的项目的
        assert!(!is_managed_under(
            project,
            &Path::new("/elsewhere/.jishu-hub/worktrees/wt-x")
        ));
        // 工作树所属的项目
        assert_eq!(project_of_managed(&worktree).as_deref(), Some(project));
        assert_eq!(project_of_managed(&root), None);
        assert_eq!(project_of_managed(project), None);
    }

    /// B01-CU-1：加 → 列 → 删。目录在 / 不在，`git worktree list` 同步；主目录一个文件没动。
    #[test]
    fn add_list_remove_stay_in_sync_with_git() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let status_before = std::fs::read_to_string(project.join("a.txt")).expect("read");

        let added = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        let worktree = PathBuf::from(&added.path);
        assert!(worktree.is_dir());
        assert!(is_managed_under(project, &worktree));
        assert_eq!(
            added.branch.as_deref(),
            worktree.file_name().and_then(|n| n.to_str())
        );
        let listed = block_on(list_managed(project)).expect("list");
        assert_eq!(listed, vec![added.clone()]);
        assert!(worktree_list_has(project, &added.path));

        // 工作树是从 HEAD 拉出来的：提交过的文件都在，主目录没动
        assert!(worktree.join("a.txt").is_file());
        assert_eq!(
            std::fs::read_to_string(project.join("a.txt")).unwrap(),
            status_before
        );
        assert_eq!(
            block_on(current_branch(project)).unwrap().as_deref(),
            Some("main")
        );

        block_on(remove(
            project,
            &worktree,
            Duration::from_secs(60),
            REMOVE_TIMED_OUT,
        ))
        .expect("remove");
        assert!(!worktree.exists());
        assert!(block_on(list_managed(project)).unwrap().is_empty());
        assert!(!worktree_list_has(project, &added.path));
        // 分支和它上面的提交都还在
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(project)
            .args(["branch", "--list"])
            .output()
            .expect("git branch");
        assert!(String::from_utf8_lossy(&out.stdout).contains(added.branch.as_deref().unwrap()));
    }

    /// 每次建都是一个新的：分支名和工作树目录都不重样，旧的那个不受影响。
    #[test]
    fn each_add_creates_its_own_branch_and_directory() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let first =
            block_on(add(repo.path(), Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 1");
        let second =
            block_on(add(repo.path(), Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 2");
        assert_ne!(first, second);
        assert_ne!(first.branch, second.branch);
        assert_eq!(block_on(list_managed(repo.path())).unwrap().len(), 2);
    }

    /// B01-CU-2：工作树里改了文件没提交 → 不删，报的是「有改动」那一种原因，目录还在。
    #[test]
    fn dirty_worktree_is_kept_and_reported_as_dirty() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        for (name, expect) in [("modified", "改了没提交"), ("untracked", "新文件没提交")]
        {
            let added =
                block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
            let worktree = PathBuf::from(&added.path);
            if name == "modified" {
                std::fs::write(worktree.join("a.txt"), "changed\n").expect("write");
            } else {
                std::fs::write(worktree.join("new.txt"), "new\n").expect("write");
            }
            assert!(block_on(is_dirty(&worktree)).unwrap(), "{expect}");
            let err = block_on(remove(
                project,
                &worktree,
                Duration::from_secs(60),
                REMOVE_TIMED_OUT,
            ))
            .expect_err("有改动不该删");
            assert!(err.starts_with(DIRTY_PREFIX), "{expect}：{err}");
            assert!(worktree.is_dir(), "{expect}：目录还在");
            assert_eq!(
                block_on(list_managed(project)).unwrap(),
                vec![added.clone()]
            );
            // 处理干净之后就能删了
            git_in(&worktree, &["checkout", "--quiet", "--", "a.txt"]);
            let _ = std::fs::remove_file(worktree.join("new.txt"));
            block_on(remove(
                project,
                &worktree,
                Duration::from_secs(60),
                REMOVE_TIMED_OUT,
            ))
            .expect("干净了就能删");
            assert!(!worktree.exists());
        }
    }

    /// 测试里造一个指向外面的目录链接：Windows 用目录联接（junction，`mklink /J`，不需要特权），
    /// 其它平台用目录符号链接。删掉工作树时这种链接只能删链接本身。
    fn make_dir_link(link: &Path, target: &Path) {
        #[cfg(target_os = "windows")]
        {
            let out = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .stdin(std::process::Stdio::null())
                .output()
                .expect("mklink");
            assert!(
                out.status.success(),
                "mklink /J 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        #[cfg(not(target_os = "windows"))]
        std::os::unix::fs::symlink(target, link).expect("symlink");
    }

    /// 工作树里有一个被 git 忽略的目录联接指向外面（真事故就是这个形状：工作树里的 develop 联接
    /// 指向用户的资料库），删工作树**不能穿过去**把外面的东西清空——删完之后外面的内容必须完好，
    /// 链接本身随树一起没了。`git worktree remove` 自己会穿过 junction，所以这条在改之前是红的。
    #[test]
    fn removing_a_worktree_never_follows_a_junction_out_of_the_tree() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("keep.txt"), "keep\n").expect("write sentinel");
        std::fs::create_dir_all(outside.path().join("notes")).expect("mkdir");
        std::fs::write(outside.path().join("notes").join("keep2.txt"), "keep2\n")
            .expect("write sentinel 2");
        let added =
            block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        let worktree = PathBuf::from(&added.path);
        // 链接名写进 .git/info/exclude：git 不把它当未跟踪的文件，树是「干净」的
        {
            use std::io::Write;
            let mut exclude = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(project.join(".git").join("info").join("exclude"))
                .expect("open exclude");
            writeln!(exclude, "/outside-link/").expect("write exclude");
        }
        make_dir_link(&worktree.join("outside-link"), outside.path());
        assert!(
            !block_on(is_dirty(&worktree)).expect("dirty check"),
            "被忽略的链接不算改动"
        );
        block_on(remove(
            project,
            &worktree,
            Duration::from_secs(60),
            REMOVE_TIMED_OUT,
        ))
        .expect("删掉");
        assert!(!worktree.exists(), "工作树目录没了");
        assert!(
            outside.path().join("keep.txt").is_file(),
            "链接外面的文件必须完好"
        );
        assert!(
            outside.path().join("notes").join("keep2.txt").is_file(),
            "链接外面的子目录必须完好"
        );
        assert!(block_on(list_managed(project)).unwrap().is_empty());
    }

    /// 已经不在了的工作树目录：删它不算错，也不多做事。
    #[test]
    fn removing_a_worktree_that_is_already_gone_is_not_an_error() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let added = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        git_in(project, &["worktree", "remove", &added.path]);
        block_on(remove(
            project,
            Path::new(&added.path),
            Duration::from_secs(60),
            REMOVE_TIMED_OUT,
        ))
        .expect("已经不在了");
        assert!(block_on(list_managed(project)).unwrap().is_empty());
    }

    /// C10（评审 P2-10）：已经不是工作树的目录（`.git` 链接被人删掉）删它不算错——判据按
    /// 退出码，不认 git 的原话。原来先查状态：状态命令在这种目录里直接失败，永远走不到
    /// 「不是工作树 → 算删掉」那一句，回的是一句没人处理得了的报错。
    #[test]
    fn removing_a_broken_worktree_counts_as_gone() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let added = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        let worktree = PathBuf::from(&added.path);
        // 把工作树的 `.git` 链接删掉：目录还在，但已经不是（能用的）工作树了
        std::fs::remove_file(worktree.join(".git")).expect("remove .git link");
        block_on(remove(
            project,
            &worktree,
            Duration::from_secs(60),
            REMOVE_TIMED_OUT,
        ))
        .expect("已经不是工作树了，按「删掉」算");
        assert!(block_on(list_managed(project)).unwrap().is_empty());
    }

    /// 分支在不在按 rev-parse 的退出码判，不看输出（C10：git 的原话语言随用户环境变）。
    #[test]
    fn branch_exists_is_judged_by_the_exit_code() {
        let Some(repo) = temp_repo() else {
            return;
        };
        assert!(!block_on(branch_exists(repo.path(), "no-such-branch")).expect("rev-parse"));
        git_in(repo.path(), &["branch", "there"]);
        assert!(block_on(branch_exists(repo.path(), "there")).expect("rev-parse"));
    }

    /// C10：撞名换名字重试的判据不认 git 的原话——第一个名字撞上已有工作树的（分支同名、目录同名），
    /// 换新名字重试能成，已占的不受影响；三个名字全撞时回一句人话，不把 git 的英文原话当答案。
    #[test]
    fn a_taken_name_is_detected_without_gits_words_and_retried() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let existing =
            block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("先占一个");
        let taken_name = Path::new(&existing.path)
            .file_name()
            .and_then(|n| n.to_str())
            .expect("名字")
            .to_string();
        let fresh_a = fresh_name();

        // 第一个撞、第二个成
        let retried = block_on(add_with_names(
            project,
            Duration::from_secs(60),
            ADD_TIMED_OUT,
            &[taken_name.clone(), fresh_a.clone()],
        ))
        .expect("撞名后换名字重试");
        assert_eq!(
            Path::new(&retried.path)
                .file_name()
                .and_then(|n| n.to_str()),
            Some(fresh_a.as_str()),
            "用的是新名字"
        );
        assert!(Path::new(&existing.path).is_dir(), "已占的工作树不受影响");
        assert_eq!(block_on(list_managed(project)).unwrap().len(), 2);

        // 名字全撞：回一句人话（撞名这件事本身按退出码判，git 的原话只作为「最后一次」的
        // 参考附在后面，不再参与任何决定）
        let names: Vec<String> = (0..ADD_ATTEMPTS).map(|_| fresh_name()).collect();
        for name in &names {
            let path = managed_root(project).join(name);
            git_in(project, &["branch", name]);
            std::fs::create_dir_all(&path).expect("mkdir 占目录");
        }
        let error = block_on(add_with_names(
            project,
            Duration::from_secs(60),
            ADD_TIMED_OUT,
            &names,
        ))
        .expect_err("全撞了建不出来");
        assert!(error.contains("撞上已有的分支或目录"), "{error}");
        // 收拾干净（那三条占名的分支和目录不归这条用例管）
        for name in &names {
            git_in(project, &["branch", "-D", name]);
            let _ = std::fs::remove_dir_all(managed_root(project).join(name));
        }
    }

    /// B01-CU-3：工作树的目录写进 `.git/info/exclude`，主目录的 git 状态里不多出东西；连着建两个
    /// 也只有一行。
    #[test]
    fn exclude_line_is_written_once_and_hides_the_worktrees() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        block_on(ensure_excluded(project)).expect("exclude 1");
        let first = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 1");
        block_on(ensure_excluded(project)).expect("exclude 2");
        let second = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 2");
        assert!(Path::new(&first.path).is_dir() && Path::new(&second.path).is_dir());

        let exclude = std::fs::read_to_string(project.join(".git").join("info").join("exclude"))
            .expect("read exclude");
        assert_eq!(
            exclude.lines().filter(|line| *line == EXCLUDE_LINE).count(),
            1,
            "{exclude}"
        );

        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(project)
            .args(["status", "--porcelain"])
            .output()
            .expect("git status");
        assert_eq!(
            String::from_utf8_lossy(&status.stdout),
            "",
            "主目录的 git 状态不该多出东西"
        );
        // 用户自己写过的内容留着
        std::fs::write(
            project.join(".git").join("info").join("exclude"),
            "notes.txt\n",
        )
        .expect("write");
        block_on(ensure_excluded(project)).expect("exclude 3");
        let exclude = std::fs::read_to_string(project.join(".git").join("info").join("exclude"))
            .expect("read exclude");
        assert_eq!(exclude, format!("notes.txt\n{EXCLUDE_LINE}\n"));
    }

    /// R1-07（评审 P1-3）：exclude 读不出来时不得当成空文件写回——用户自己的忽略规则会丢。
    /// 最常见的「读不出来」是文件不是 UTF-8（旧编辑器存成 GBK、带中文注释）。这时要报错、
    /// 文件一个字节不动；文件不存在才算「空的」，照常写。
    #[test]
    fn an_unreadable_exclude_file_is_left_untouched_and_reported() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let exclude = project.join(".git").join("info").join("exclude");
        // GBK 的「中文」两个字（0xD6 0xD0 0xCE 0xC4）：不是合法 UTF-8
        let gbk = [0xD6u8, 0xD0, 0xCE, 0xC4];
        let mut original = gbk.to_vec();
        original.extend_from_slice(b"notes.txt\r\n");
        std::fs::write(&exclude, &original).expect("write exclude");

        let err = block_on(ensure_excluded(project)).expect_err("非 UTF-8 要报错，不当空文件");
        assert!(err.contains(&exclude.display().to_string()), "{err}");
        assert!(
            std::fs::read(&exclude).expect("read back") == original,
            "文件必须一个字节不动"
        );

        // 文件不存在：照常写（这一半是原有行为，放在一起守着）
        std::fs::remove_file(&exclude).expect("remove");
        block_on(ensure_excluded(project)).expect("exclude（文件不存在时照常写）");
        let written = std::fs::read(&exclude).expect("read");
        assert!(String::from_utf8_lossy(&written).contains(EXCLUDE_LINE));
    }

    /// B01-CU-4：git 卡住不返回 → 到期限就回超时错误，不挂死。让 `git worktree add` 卡在它自带的
    /// 检出后钩子上（只设在这个临时仓库里，不碰全局 git 配置）。
    ///
    /// 钩子里卡着的用原生的 `ping`，不用 Git 自带的 `sleep`：那一个是 MSYS 程序，到点 `taskkill /T /F`
    /// 之后要等它自己睡完这一觉，调用方才返回（实跑量到 30.3 秒；卡在 `ping` 上 2 秒内就回）。那是
    /// 所有 git 命令共用的超时收尾（`process_control::terminate_process_tree`）本来的样子，不归这条
    /// 用例守；这里和 `commands::git_branch` 那条超时用例用同一个办法，验的是到点就回、回的是哪句话。
    #[test]
    fn a_hanging_git_is_cut_off_at_the_deadline() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let hooks = project.join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).expect("mkdir hooks");
        #[cfg(target_os = "windows")]
        let hook = "#!/bin/sh\nping -n 30 127.0.0.1 > /dev/null\n";
        #[cfg(not(target_os = "windows"))]
        let hook = "#!/bin/sh\nsleep 30\n";
        std::fs::write(hooks.join("post-checkout"), hook).expect("write hook");
        git_in(project, &["config", "core.hooksPath", ".git/hooks"]);

        let started = Instant::now();
        let err = block_on(add(project, Duration::from_secs(1), ADD_TIMED_OUT))
            .expect_err("should time out");
        assert!(err.contains("建工作树超过 1 秒还没结束"), "{err}");
        assert!(err.contains("git worktree list"), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "超时后没有及时返回：{:?}",
            started.elapsed()
        );
        // 卡在半路的那一个收掉，别留在临时仓库里占着进程
        for worktree in block_on(list_managed(project)).unwrap() {
            git_in(project, &["worktree", "remove", "--force", &worktree.path]);
        }
        git_in(project, &["config", "--unset", "core.hooksPath"]);
    }

    /// 放在那个目录下、但不是这个仓库的工作树的东西：不列，也就不会被 hub 删。
    #[test]
    fn foreign_directories_under_the_worktree_root_are_not_listed() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let root = managed_root(project);
        let empty = root.join("just-a-folder");
        std::fs::create_dir_all(&empty).expect("mkdir");
        let foreign_repo = root.join("another-repo");
        std::fs::create_dir_all(&foreign_repo).expect("mkdir");
        git_in(&foreign_repo, &["init", "--quiet"]);
        let added = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        assert_eq!(block_on(list_managed(project)).unwrap(), vec![added]);
        assert!(empty.is_dir() && foreign_repo.is_dir());
    }

    /// 空仓库（一次提交都没有）建不出工作树：把 git 的原话报上来。
    #[test]
    fn an_empty_repository_reports_gits_own_words() {
        if !git_installed() {
            eprintln!("skip：机器上没有 git");
            return;
        }
        let dir = tempfile::tempdir().expect("tempdir");
        git_in(dir.path(), &["init", "--quiet"]);
        let err = block_on(add(dir.path(), Duration::from_secs(60), ADD_TIMED_OUT))
            .expect_err("空仓库建不出工作树");
        assert!(err.starts_with("启用工作树失败："), "{err}");
        assert!(err.contains("invalid reference"), "{err}");
    }

    /// 会话和工作树的关系：记录里没有 → 在主目录；记录指向的目录还在 → 在工作树里；目录没了 → 照实说丢了。
    #[test]
    fn session_worktree_follows_the_record_and_the_directory() {
        let role = FakeRole::default();
        assert_eq!(
            session_worktree(Some(&role), "p", "nope"),
            SessionWorktree::Main
        );
        assert_eq!(session_worktree(None, "p", "nope"), SessionWorktree::Main);

        let dir = tempfile::tempdir().expect("tempdir");
        let gone = dir.path().join("gone");
        let record = WorktreeSession {
            session_id: "s".to_string(),
            worktree_path: gone.to_string_lossy().to_string(),
        };
        role.bind("s", &record.worktree_path);
        assert_eq!(
            session_worktree(Some(&role), "p", "s"),
            SessionWorktree::Lost(record.clone())
        );

        std::fs::create_dir_all(&gone).expect("mkdir");
        assert_eq!(
            session_worktree(Some(&role), "p", "s"),
            SessionWorktree::Live(record.worktree_path.clone())
        );
    }

    /// v0.10.2 需求16：按名字建树（任务步骤备树 `add_named`）——传名传基点；目录已在（同仓库）复用；
    /// 分支在而目录不在（上一轮删了目录、提交还在）检出既有分支；`head_commit` / `branch_merged` 的口径。
    #[test]
    fn named_trees_are_created_reused_and_checked_out() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let limit = Duration::from_secs(60);

        // 从 main 拉：目录、分支都按给的名字。
        let first =
            block_on(add_named(project, "t-step", "main", limit, ADD_TIMED_OUT)).expect("add");
        assert!(Path::new(&first.path).is_dir());
        assert_eq!(first.branch.as_deref(), Some("t-step"));
        assert_eq!(
            block_on(current_branch(Path::new(&first.path))).expect("branch"),
            Some("t-step".to_string())
        );
        let commit = block_on(head_commit(Path::new(&first.path))).expect("commit");
        assert_eq!(commit.len(), 40, "是完整的提交号");
        // 分支就在 main 上，还没往前走：算已合并；往前走一个提交就不算。
        assert!(block_on(branch_merged(project, "t-step", "main")).expect("merged"));
        std::fs::write(Path::new(&first.path).join("b.txt"), "b\n").expect("write");
        git_in(Path::new(&first.path), &["add", "b.txt"]);
        git_in(
            Path::new(&first.path),
            &["commit", "--quiet", "-m", "ahead"],
        );
        assert!(!block_on(branch_merged(project, "t-step", "main")).expect("not merged"));

        // 目录已在：同一棵树原样复用（不因再次备树报错）。
        let again =
            block_on(add_named(project, "t-step", "main", limit, ADD_TIMED_OUT)).expect("reuse");
        assert_eq!(path_key(&again.path), path_key(&first.path));

        // 分支在、目录不在：检出既有分支，上一轮的提交还在。
        std::fs::remove_dir_all(Path::new(&first.path)).expect("remove dir");
        git_in(project, &["worktree", "prune"]);
        let back =
            block_on(add_named(project, "t-step", "main", limit, ADD_TIMED_OUT)).expect("checkout");
        assert_eq!(path_key(&back.path), path_key(&first.path));
        let still_there =
            std::fs::read_to_string(Path::new(&first.path).join("b.txt")).expect("read");
        // 换行按 git 的 autocrlf 走（检出可能给 CRLF），比内容不比字节。
        assert_eq!(still_there.trim(), "b", "上一轮的提交还在");
    }

    /// 同一个名字并发备树（共用组的两步同一时刻派发）：一成一复用，谁也不挂、谁也不报错。
    #[test]
    fn concurrent_named_adds_on_one_repo_settle() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path().to_path_buf();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let results = runtime.block_on(async {
            let a = add_named(
                &project,
                "t-race",
                "main",
                Duration::from_secs(60),
                ADD_TIMED_OUT,
            );
            let b = add_named(
                &project,
                "t-race",
                "main",
                Duration::from_secs(60),
                ADD_TIMED_OUT,
            );
            let (a, b) = tokio::join!(a, b);
            (a, b)
        });
        for (label, result) in [("a", &results.0), ("b", &results.1)] {
            let tree = result
                .as_ref()
                .unwrap_or_else(|e| panic!("{label} 报错：{e}"));
            assert!(Path::new(&tree.path).is_dir());
            assert_eq!(tree.branch.as_deref(), Some("t-race"));
        }
        assert_eq!(
            path_key(&results.0.expect("a").path),
            path_key(&results.1.expect("b").path),
            "两个都落在同一棵树上"
        );
    }

    /// 第三步：子代理的树列得出来——按项目的 `git worktree list` 认（路径在 `<hub home>/worktrees`
    /// 下面、叶子以 `pi-worktree-` 开头）；别的仓库的、不长那样的、空目录、hub 自己建的树都不列；
    /// 在树 B 里派的子代理（第二层是 B 的目录名，不是仓库目录名）也要列。列出来的树 hub 不删
    /// （浮层里只给人看）。
    #[tokio::test]
    async fn subagent_trees_are_listed_from_the_hub_root_only() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", home.path());
        let project = repo.path();
        let repo_dir = project.file_name().unwrap().to_str().unwrap().to_string();
        let root = home.path().join("worktrees").join(&repo_dir);

        // 形状不对的（不带 pi-worktree- 前缀）和空目录：不列。
        std::fs::create_dir_all(root.join("not-a-worktree")).expect("mkdir");
        std::fs::create_dir_all(root.join("pi-worktree-empty")).expect("mkdir");
        assert!(subagent_trees(project).await.unwrap().is_empty());

        // 一棵真的：pi-worktree-<runId>-1，和仓库同源。
        let sub = root.join("pi-worktree-abc123-1");
        git_in(
            project,
            &[
                "worktree",
                "add",
                "-b",
                "pi-subagents/run-1",
                &sub.to_string_lossy(),
            ],
        );
        let listed = subagent_trees(project).await.unwrap();
        assert_eq!(listed.len(), 1, "{listed:?}");
        assert!(
            same_path(&listed[0].path, &sub.to_string_lossy()),
            "{}",
            listed[0].path
        );
        assert_eq!(listed[0].branch.as_deref(), Some("pi-subagents/run-1"));

        // 别的仓库的 pi-worktree-*（<根>/别的仓库目录/…）：不列。
        let other_repo = tempfile::tempdir().unwrap();
        git_in(other_repo.path(), &["init", "--quiet"]);
        git_in(
            other_repo.path(),
            &["commit", "--allow-empty", "--quiet", "-m", "init"],
        );
        let foreign = home
            .path()
            .join("worktrees")
            .join("some-other-repo")
            .join("pi-worktree-x-1");
        git_in(
            other_repo.path(),
            &["worktree", "add", &foreign.to_string_lossy()],
        );
        assert_eq!(
            subagent_trees(project).await.unwrap().len(),
            1,
            "别的仓库的不列"
        );

        // hub 自己建的树（项目 .jishu-hub/worktrees/ 下）不算子代理的。
        let _own = add_named(
            project,
            "wt-01a2b3c4-1",
            "main",
            Duration::from_secs(60),
            ADD_TIMED_OUT,
        )
        .await
        .expect("own");
        assert_eq!(subagent_trees(project).await.unwrap().len(), 1);

        // 在 hub 自己建的树里派子代理：那一层的目录名是那棵树的目录名（不是仓库目录名）——
        // 按 worktree list 认，照样列出来。
        let sub_from_tree = root.join("wt-01a2b3c4-1").join("pi-worktree-def456-1");
        git_in(
            project,
            &[
                "worktree",
                "add",
                "-b",
                "pi-subagents/run-2",
                &sub_from_tree.to_string_lossy(),
            ],
        );
        let listed = subagent_trees(project).await.unwrap();
        assert_eq!(listed.len(), 2, "{listed:?}");
        let from_tree = listed
            .iter()
            .find(|t| same_path(&t.path, &sub_from_tree.to_string_lossy()))
            .expect("在树里派的子代理的树也要列");
        assert_eq!(from_tree.branch.as_deref(), Some("pi-subagents/run-2"));

        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 短号、前缀、名字清洗：会话号取到第一个「-」为止；智能体给的名字收进目录名该有的样子。
    #[test]
    fn short_ids_prefixes_and_sanitized_names() {
        assert_eq!(session_short_id("01a2439e-b84b-71ad"), "01a2439e");
        assert_eq!(session_tree_prefix("01a2439e-b84b-71ad"), "wt-01a2439e-");
        // 没有连字符 / 空号：不空着（名字总要起）。
        assert_eq!(session_short_id("plain"), "plain");
        assert_eq!(session_short_id(""), "x");
        assert_eq!(sanitize_tree_name("feature login"), "feature-login");
        assert_eq!(sanitize_tree_name("..\\evil\\path"), "..-evil-path");
        assert_eq!(sanitize_tree_name("全是中文"), "tree");
        assert_eq!(sanitize_tree_name("--"), "tree");
    }

    /// 同一拍并行的两次「不带名字的 create」要建出两棵不同的树（2026-12-20 真机 GW-4：智能体
    /// 同一条消息里连发两次 create，两次回话一模一样、磁盘上只有一棵）。红证据在旧代码上取得：
    /// 按旧路径「两次算号都做完、再并行两个建树」稳定复现（`next_default_tree_name` 只读现状、
    /// 不占号，两次都拿到 `-1`；`add_named` 对同名目录按「复用」返回，后到的白捡）。修法是默认名
    /// 的「算号 + 建树」走 [`add_default_for_session`] 的会话串行锁，成为一个不可分割的步骤——
    /// 用例固定驱动串行入口，怎么交错都各建各的。
    #[tokio::test]
    async fn same_flurry_default_creates_make_distinct_trees() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let sid = "01a29188-a9ff-7391-ac26-89726a3f7053";
        let (first, second) = tokio::join!(
            add_default_for_session(project, sid, "HEAD", Duration::from_secs(60), ADD_TIMED_OUT),
            add_default_for_session(project, sid, "HEAD", Duration::from_secs(60), ADD_TIMED_OUT),
        );
        let (first, name_a) = first.expect("第一次 create");
        let (second, name_b) = second.expect("第二次 create");
        assert!(
            !same_path(&first.path, &second.path),
            "一拍两次默认 create 建出了同一棵：{}（{} / {}）",
            first.path,
            name_a,
            name_b
        );
        let mut names = vec![name_a.clone(), name_b.clone()];
        names.sort();
        assert_eq!(
            names,
            vec!["wt-01a29188-1".to_string(), "wt-01a29188-2".to_string()],
            "号要接着排"
        );
        assert!(Path::new(&first.path).is_dir() && Path::new(&second.path).is_dir());
        // 各自的分支也在（名字和目录同名）。
        assert_eq!(first.branch.as_deref(), Some("wt-01a29188-1"));
        assert_eq!(second.branch.as_deref(), Some("wt-01a29188-2"));
    }

    /// 一个会话名下的树按名字前缀认：`wt-<它的短号>-` 开头的是它的，别的会话的不是；
    /// 默认名从最小空号起（目录和分支都不占的那个）。
    #[test]
    fn a_sessions_trees_belong_by_name_and_default_names_number_up() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let mine = "01a2b3c4-1111";
        let other = "99z9z9z9-2222";
        let limit = Duration::from_secs(60);

        // 它的一棵、别人的两棵。
        let own = block_on(add_named(
            project,
            "wt-01a2b3c4-1",
            "main",
            limit,
            ADD_TIMED_OUT,
        ))
        .expect("own");
        let _foreign = block_on(add_named(
            project,
            "wt-99z9z9z9-1",
            "main",
            limit,
            ADD_TIMED_OUT,
        ))
        .expect("foreign 1");
        let _foreign2 = block_on(add_named(
            project,
            "wt-99z9z9z9-fix",
            "main",
            limit,
            ADD_TIMED_OUT,
        ))
        .expect("foreign 2");
        let mine_trees = block_on(trees_of_session(project, mine)).expect("list");
        assert_eq!(mine_trees, vec![own.clone()], "只认带自己短号的");
        assert!(
            block_on(trees_of_session(project, other))
                .expect("list other")
                .len()
                == 2
        );

        // 默认名：1 号已经占了（目录在），下一个是 2；把 1 的目录收走、分支留着 → 还是 1
        //（目录和分支都不占才算空号）。
        assert_eq!(
            block_on(next_default_tree_name(project, mine)).expect("next"),
            "wt-01a2b3c4-2"
        );
        std::fs::remove_dir_all(Path::new(&own.path)).expect("remove dir");
        git_in(project, &["worktree", "prune"]);
        assert_eq!(
            block_on(next_default_tree_name(project, mine)).expect("next"),
            "wt-01a2b3c4-2",
            "目录没了、分支还占着 1 号：不重复用"
        );
        git_in(project, &["branch", "-D", "wt-01a2b3c4-1"]);
        assert_eq!(
            block_on(next_default_tree_name(project, mine)).expect("next"),
            "wt-01a2b3c4-1",
            "目录和分支都不占了，1 号又是空号"
        );
    }
}
