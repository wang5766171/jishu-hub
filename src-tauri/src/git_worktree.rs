//! v0.10.1 需求2：会话级 git 工作树（git 分支浮层最下面一栏「Worktree」）。
//!
//! 用户原话（v0.10.0 需求5 第 6 条）：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能」
//! ——参考图最下面一栏是「Worktree / 本次使用 Worktree」，v0.10.0 只做了分支部分，这一栏是本需求。
//!
//! 一句话：打开开关后，这个对话里的命令在一个独立的 git 工作树里跑，主目录不动；关掉时清理
//! （工作树里有没提交的改动时不删，说明原因）。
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
//! - 某个会话用哪个工作树：它自己的会话记录（记录里记着的工作目录）；
//! - 哪个工作树还没人用（「下一个新对话」的落脚点）：没有任何会话记录指向它。
//!
//! hub 自己只记一样进程内的东西：新对话的第一句话发出去、到会话记录落盘之间的那几秒里，哪个
//! 工作树已经被谁领走（[`claim_standby`]），免得两个新对话挤进同一个工作树；这几秒里浮层拿真实
//! 会话号来问「这个会话在不在工作树里」，也按这一条答（[`session_worktree`]，评审 R1-06——
//! 引擎的会话头要等第一句话落盘才建，那之前不能急着说「不在」）。程序一重启它就没了，
//! 也该没了——那时会话记录已经落盘，「有没有人在用」问记录就知道。
//!
//! 测试一律在临时 git 仓库里做（`tests`），不碰任何真实项目；git 的调用口径和分支徽标同一套
//!（`commands::git_branch::run_git`：不给交互、不占主线程、超时杀整棵进程树）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::agent::{AgentCapabilities, AgentRegistry, WorktreeSession, WorktreeSessionAdapter};
use crate::commands::git_branch::{failed, run_git, READ_TIMED_OUT, READ_TIMEOUT};
use crate::AppState;

/// 工作树在项目里的位置（E5：`<项目>/.jishu-hub/worktrees/`）。
const WORKTREE_PARENT: &str = ".jishu-hub";
const WORKTREE_DIR: &str = "worktrees";
/// 写进 `.git/info/exclude` 的那一行：有前导斜杠 = 只管仓库根下的这一层（不改用户的 `.gitignore`）。
const EXCLUDE_LINE: &str = "/.jishu-hub/worktrees/";

/// 结构化错误前缀（前端按前缀判断、换成界面语言的说明）：工作树里有没提交的改动，没有删。
pub(crate) const DIRTY_PREFIX: &str = "[worktree_dirty] ";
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

fn fresh_name() -> String {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    format!("wt-{stamp}-{}", &suffix[..4])
}

/// 建工作树最多试几个名字（撞名就换下一个；连续撞满说明有别的东西在批量占名，回一句人话）。
const ADD_ATTEMPTS: usize = 3;

/// 建一个新工作树：新分支（名字和工作树目录同名，`wt-<日期>-<时分秒>-<四位随机>`）从当前的 HEAD 拉，
/// 主目录一条文件不动。名字撞上了（分支或目录已经在）就换一个再试——撞名按文件系统和 rev-parse
/// 的退出码判（评审 C10 / P2-10），**不认 git 的原话**：git 的输出语言随用户环境变，原话只进
/// 错误说明。别的原因原样报（空仓库「invalid reference: HEAD」之类）。
pub(crate) async fn add(
    project_path: &Path,
    limit: Duration,
    timed_out: &str,
) -> Result<GitWorktree, String> {
    let names: Vec<String> = (0..ADD_ATTEMPTS).map(|_| fresh_name()).collect();
    add_with_names(project_path, limit, timed_out, &names).await
}

/// [`add`] 的本体：按给定的名字挨个试（测试用例用同一个入口塞固定的名字）。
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

/// 删掉一个工作树（`git worktree remove`，**不加强制**）：只删检出目录，分支和它上面的提交都留着。
/// 里面有没提交 / 没跟踪的文件时 git 自己会拒绝——这里先查一遍状态，挡下来的时候回
/// `[worktree_dirty]`，工作树原样留着。目录已经不在了、或者已经不是（能用的）工作树了
/// （有人在终端里动过）算删掉——判据一律按退出码 / 文件系统（评审 C10 / P2-10），
/// **不认 git 的原话**：git 的输出语言随用户环境变，原话只进错误说明。
pub(crate) async fn remove(
    project_path: &Path,
    worktree_path: &Path,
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
    let output = run_git(
        project_path,
        &["worktree", "remove", &worktree_path.to_string_lossy()],
        limit,
        timed_out,
    )
    .await?;
    if output.status.success() {
        return Ok(());
    }
    // 查状态和删之间有人改了文件：git 也会拒——再查一遍状态（同一套退出码口径），
    // 真有改动按「有改动没删」报；已经干净了就把 git 的原话报上来
    if is_dirty(worktree_path).await.unwrap_or(false) {
        return Err(format!("{DIRTY_PREFIX}{}", worktree_path.display()));
    }
    Err(failed("停用并清理", &output))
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

// ── 哪个工作树还没人用 ──

/// 没有任何会话在用的工作树，按建的先后（新的在后）。「下一个新对话」从这里面挑。
pub(crate) async fn standbys(
    project_path: &Path,
    role: &dyn WorktreeSessionAdapter,
) -> Result<Vec<GitWorktree>, String> {
    let mut free: Vec<GitWorktree> = list_managed(project_path).await?;
    if free.is_empty() {
        return Ok(free);
    }
    let used = role.sessions_in_worktrees(&project_path.to_string_lossy());
    free.retain(|worktree| {
        !used
            .iter()
            .any(|session| same_path(&session.worktree_path, &worktree.path))
    });
    Ok(free)
}

/// 交给「下一个新对话」的那一个：没人用的里面最新的。没有 → `None`（得新建）。
pub(crate) async fn standby(
    project_path: &Path,
    role: &dyn WorktreeSessionAdapter,
) -> Result<Option<GitWorktree>, String> {
    Ok(standbys(project_path, role).await?.pop())
}

#[derive(Default)]
struct Claims {
    /// 工作树的路径键 →（领走它的会话号，工作树的路径，什么时候领的）。领的时候是新对话的
    /// 临时号；真实会话号解析出来之后跟着换名（[`follow_claim_identity`]）——引擎的会话头
    /// 落盘之前的那几秒，浮层拿真实号来问（[`session_worktree`]），按这一条答。
    taken: HashMap<String, (String, String, Instant)>,
}

fn claims() -> &'static Mutex<Claims> {
    static CLAIMS: OnceLock<Mutex<Claims>> = OnceLock::new();
    CLAIMS.get_or_init(|| Mutex::new(Claims::default()))
}

/// 一条领用记录多久没人认领就作废。新对话的第一句话发出后，会话记录几秒内就落盘——落了盘的
/// 工作树就不会再被当成没人用（[`standbys`] 问的是会话记录）；过了这个时长还没有记录指向它，
/// 说明那一句话没发成（或者只是跑了条不落记录的扩展命令），别让它一直占着。
fn claim_ttl() -> Duration {
    Duration::from_secs(120)
}

/// 新对话的第一句话要发出去了：给它领一个没人用的工作树。没有可领的 → `None`（这个对话在
/// 主目录里跑）。只有界面发话的那条路会来领（`chat::send_message`）——引擎拉起的步骤会话不领。
///
/// 挑哪个、记下来这两步在同一次持锁里完成（评审 C2 / P2-2）：git 的活儿（列没人用的）在锁外
/// 做，持锁不做 IO；两个对话并发来领时，后拿锁的看得见先拿锁的记录，不会再挤进同一个。
pub(crate) async fn claim_standby(
    project_path: &Path,
    role: &dyn WorktreeSessionAdapter,
    pending_key: &str,
) -> Result<Option<String>, String> {
    let free = standbys(project_path, role).await?;
    let mut guard = claims().lock().unwrap_or_else(|e| e.into_inner());
    guard
        .taken
        .retain(|_, (_, _, at)| at.elapsed() < claim_ttl());
    let candidate = free
        .into_iter()
        .rev()
        .find(|worktree| {
            !guard
                .taken
                .get(&path_key(&worktree.path))
                .is_some_and(|(owner, _, _)| owner != pending_key)
        })
        .map(|worktree| worktree.path);
    if let Some(path) = &candidate {
        guard.taken.insert(
            path_key(path),
            (pending_key.to_string(), path.clone(), Instant::now()),
        );
    }
    Ok(candidate)
}

/// 领用记录跟着会话身份走：领的时候记的是新对话的临时号，引擎握手给出真实会话号之后换成
/// 真实号（调用点：`chat::send_turn` 的会话解析回调，和进程表 / 工具集那些搬家是同一批）。
/// 这样引擎的会话头落盘之前，浮层拿真实号来问（[`session_worktree`]）也答得上。
/// 没有以 `pending_key` 领着的记录时什么都不做（老会话、不走这条链的会话）。
pub(crate) fn follow_claim_identity(pending_key: &str, session_id: &str) {
    let mut guard = claims().lock().unwrap_or_else(|e| e.into_inner());
    for (owner, _, _) in guard.taken.values_mut() {
        if owner == pending_key {
            *owner = session_id.to_string();
        }
    }
}

/// 引擎的会话头还没有（记录里没有这个会话）时，「这个会话在不在工作树里」按 hub 自己的
/// 领用记录答（评审 R1-06 / P1-2）：hub 知道自己刚把这个进程放进了哪个工作树，别急着下
/// 「不在」的结论。只在领用记录还有效时答（[`claim_ttl`]，有时限）；不是本项目里 hub 建的
/// 那种路径、或目录已经不在了，都照主目录算——领用记录这时还没有会话文件可改，没什么可收拾的。
fn claimed_worktree_for(session_id: &str, project_path: &str) -> SessionWorktree {
    let claimed = {
        let mut guard = claims().lock().unwrap_or_else(|e| e.into_inner());
        guard
            .taken
            .retain(|_, (_, _, at)| at.elapsed() < claim_ttl());
        guard
            .taken
            .values()
            .find(|(owner, _, _)| owner == session_id)
            .map(|(_, path, _)| path.clone())
    };
    let Some(worktree) = claimed else {
        return SessionWorktree::Main;
    };
    let path = Path::new(&worktree);
    if is_managed_under(Path::new(project_path), path) && path.is_dir() {
        SessionWorktree::Live(worktree)
    } else {
        SessionWorktree::Main
    }
}

/// 领了没用上（这句话没发出去）：把工作树放回去，下一个新对话还能用。
pub(crate) fn release_claim(worktree_path: &str, pending_key: &str) {
    let mut guard = claims().lock().unwrap_or_else(|e| e.into_inner());
    if guard
        .taken
        .get(&path_key(worktree_path))
        .is_some_and(|(owner, _, _)| owner == pending_key)
    {
        guard.taken.remove(&path_key(worktree_path));
    }
}

/// 工作树被收拾掉了（停用并清理）：它的领用记录一并作废，不管是谁领的。
pub(crate) fn forget_claim(worktree_path: &str) {
    claims()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .taken
        .remove(&path_key(worktree_path));
}

/// 测试口：清掉这个项目的领用记录（领用记录是全进程一份、各条用例并行跑——只清自己的，不碰别人正在用的）。
#[cfg(test)]
pub(crate) fn clear_claims_for_test(project_path: &Path) {
    let root = path_key(&managed_root(project_path).to_string_lossy());
    claims()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .taken
        .retain(|key, _| !key.starts_with(&root));
}

/// 测试口：把这个项目的领用记录的时间拨早（造「过了时限」），不用真等。只拨自己的，不碰别的用例的。
#[cfg(test)]
fn age_claims_for_test(project_path: &Path, extra: Duration) {
    let root = path_key(&managed_root(project_path).to_string_lossy());
    let mut guard = claims().lock().unwrap_or_else(|e| e.into_inner());
    for (key, (_, _, at)) in guard.taken.iter_mut() {
        if key.starts_with(&root) {
            if let Some(older) = at.checked_sub(extra) {
                *at = older;
            }
        }
    }
}

/// 新对话（还没有会话号，或者只有临时号）的第一句话要发出去了——给它领一个没人用的工作树。
/// 发送入口 `chat::send_message` 调，只有界面发话的这一条路会领（引擎拉起的步骤会话直接进入口本体，
/// 不领：任务级的「在 Worktree 中执行」不在本版）。
///
/// 返回 `(会话号, 工作树, 领用记录)`：不是新对话、这家智能体不支持工作树、没有可领的 →
/// `(原样, None, None)`，这个对话照常在项目目录里跑。第三项是（工作树，临时会话号），话没发出去时
/// 拿它归还（[`release_claim`]）。还没有会话号、又真领到了的时候，才需要提前定一个临时号——领不到
/// 就什么都不改。
pub(crate) async fn claim_for_new_session(
    state: &Mutex<AppState>,
    agent_id: &str,
    project_path: &str,
    session_id: Option<String>,
) -> (Option<String>, Option<String>, Option<(String, String)>) {
    if session_id
        .as_deref()
        .is_some_and(|sid| !crate::agent::command_config::is_transient_session_id(sid))
    {
        return (session_id, None, None);
    }
    let project_path = crate::project::resolve_project_root_or_default(project_path);
    let registry = match state.lock() {
        Ok(s) => s.registry.clone(),
        Err(_) => return (session_id, None, None),
    };
    let Some(role) = role_of(&registry, agent_id) else {
        return (session_id, None, None);
    };
    // 不规范化路径（Windows 上 canonicalize 会带出 `\\?\` 前缀，git 和引擎的目录编码都不认）：
    // 比对一律走 [`same_path`]，大小写和斜杠不算差别。
    let project = PathBuf::from(&project_path);
    if !project.is_dir() {
        return (session_id, None, None);
    }
    // 还没有会话号、又真领到了的时候才需要提前定一个临时号：先备一个，领不到就不用它
    let key = session_id
        .clone()
        .unwrap_or_else(|| format!("pending-{}", uuid::Uuid::new_v4()));
    match claim_standby(&project, role, &key).await {
        Ok(Some(path)) => {
            // 原来就没有会话号：领到了，这个临时号就是它的会话号
            let session_id = session_id.or_else(|| Some(key.clone()));
            (session_id, Some(path.clone()), Some((path, key)))
        }
        _ => (session_id, None, None),
    }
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
/// 记录里还没有这个会话（引擎的会话头没落盘——新对话第一句发出后的头几秒）→ 按 hub 自己的
/// 领用记录答（[`claimed_worktree_for`]，评审 R1-06），不急着下「不在」的结论。
pub(crate) fn session_worktree(
    role: Option<&dyn WorktreeSessionAdapter>,
    project_path: &str,
    session_id: &str,
) -> SessionWorktree {
    let Some(role) = role else {
        return SessionWorktree::Main;
    };
    match role.session_worktree(session_id, project_path) {
        None => claimed_worktree_for(session_id, project_path),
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
        clear_claims_for_test(project);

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
        clear_claims_for_test(project);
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
        clear_claims_for_test(project);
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

    /// 没人用的工作树是「下一个新对话」的落脚点：有会话记录指向它之后就不算了。
    #[test]
    fn a_worktree_stops_being_a_standby_once_a_session_uses_it() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let role = FakeRole::default();
        clear_claims_for_test(project);
        assert!(block_on(standbys(project, &role)).unwrap().is_empty());

        let first = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 1");
        let second = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add 2");
        // 两个都还没人用，按建的先后排；「下一个新对话」拿的是最新的那个
        let free = block_on(standbys(project, &role)).unwrap();
        assert_eq!(free, vec![first.clone(), second.clone()]);
        assert_eq!(
            block_on(standby(project, &role)).unwrap(),
            Some(second.clone())
        );

        // 一个会话落在了新的那个里：它不再是没人用的
        role.bind("sess-2", &second.path);
        assert_eq!(
            block_on(standbys(project, &role)).unwrap(),
            vec![first.clone()]
        );
        // 路径写法不同（斜杠；Windows 上还有大小写）也算同一个
        let mut other_spelling = first.path.replace('\\', "/");
        if cfg!(windows) {
            other_spelling = other_spelling.to_uppercase();
        }
        role.bind("sess-1", &other_spelling);
        assert!(block_on(standbys(project, &role)).unwrap().is_empty());
        assert_eq!(sessions_using(&role, "p", &first.path).len(), 1);

        // 会话回到主目录之后，它用的工作树又空出来了（另一个还被 sess-2 用着）
        let bound = sessions_using(&role, "p", &first.path);
        release_sessions(&role, "p", &bound).expect("release");
        assert_eq!(
            block_on(standbys(project, &role)).unwrap(),
            vec![first.clone()]
        );
    }

    /// 新对话的第一句话领走最新的那个没人用的工作树；几秒内再来一个新对话领不到同一个
    /// （已经有人领了），发失败了放回去之后又能领。
    #[test]
    fn claims_keep_two_new_conversations_out_of_the_same_worktree() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let role = FakeRole::default();
        clear_claims_for_test(project);
        let only = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        // 浮层里那一栏照旧把它当「下一个新对话的落脚点」显示——领用记录只管拦第二个
        assert_eq!(
            block_on(standbys(project, &role)).unwrap(),
            vec![only.clone()]
        );

        let claimed = block_on(claim_standby(project, &role, "pending-a")).unwrap();
        assert_eq!(claimed.as_deref(), Some(only.path.as_str()));
        // 同一句话重试（同一个临时会话号）还是它
        assert_eq!(
            block_on(claim_standby(project, &role, "pending-a")).unwrap(),
            claimed
        );
        // 另一个新对话：没人用的工作树都被领了，这个对话在主目录里跑
        assert_eq!(
            block_on(claim_standby(project, &role, "pending-b")).unwrap(),
            None
        );

        release_claim(&only.path, "pending-b");
        assert_eq!(
            block_on(claim_standby(project, &role, "pending-b")).unwrap(),
            None,
            "不是自己领的不放"
        );
        release_claim(&only.path, "pending-a");
        assert_eq!(
            block_on(claim_standby(project, &role, "pending-b")).unwrap(),
            claimed
        );

        // 记录落了盘：会话已经在用它，谁来都领不到
        role.bind("pending-b", &only.path);
        assert_eq!(
            block_on(claim_standby(project, &role, "pending-c")).unwrap(),
            None
        );
        clear_claims_for_test(project);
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

    /// R1-06（评审 P1-2）：新对话领了工作树、真实会话号解析出来了，引擎的会话头还没落盘——
    /// 这时问「这个会话在不在工作树里」按领用记录答，不回「不在」（原来只认会话头，徽标退回
    /// 主目录的分支）。领用记录跟着身份走到真实号；有时限，过了就照主目录算。
    #[test]
    fn an_unresolved_session_answers_from_the_claim_until_the_record_lands() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let role = FakeRole::default(); // 没有任何会话记录：会话头还没落盘
        clear_claims_for_test(project);
        let only = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");

        let claimed = block_on(claim_standby(project, &role, "pending-abc")).unwrap();
        assert_eq!(claimed.as_deref(), Some(only.path.as_str()));
        // 领的时候记的是临时号：拿临时号问，答工作树
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "pending-abc"),
            SessionWorktree::Live(only.path.clone())
        );

        // 真实会话号解析出来，领用记录跟着换名：拿真实号问，照样答工作树；旧号不再答
        follow_claim_identity("pending-abc", "real-123");
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "real-123"),
            SessionWorktree::Live(only.path.clone())
        );
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "pending-abc"),
            SessionWorktree::Main
        );
        // 别的会话号不受影响
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "someone-else"),
            SessionWorktree::Main
        );

        // 时限过了（会话头一直没落盘）→ 照主目录算，不无限期
        age_claims_for_test(project, claim_ttl() + Duration::from_secs(1));
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "real-123"),
            SessionWorktree::Main
        );

        // 领用放回了（这句话没发出去）也不答
        let again = block_on(claim_standby(project, &role, "pending-def")).unwrap();
        release_claim(again.as_deref().expect("claimed"), "pending-def");
        assert_eq!(
            session_worktree(Some(&role), &project.to_string_lossy(), "pending-def"),
            SessionWorktree::Main
        );
        clear_claims_for_test(project);
    }

    /// C2（评审 P2-2）：领用的「查」和「记」在同一次持锁里——并发来领时，同一个工作树只有
    /// 一个对话领得到（原来查、记各拿各的锁，几个对话能同时通过检查、全记成自己的）。
    #[test]
    fn concurrent_claims_never_hand_out_the_same_worktree() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        let only = block_on(add(project, Duration::from_secs(60), ADD_TIMED_OUT)).expect("add");
        let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
        const THREADS: usize = 6;
        const ROUNDS: usize = 25;
        for round in 0..ROUNDS {
            clear_claims_for_test(project);
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(THREADS));
            let mut handles = Vec::new();
            for k in 0..THREADS {
                let barrier = barrier.clone();
                let dir = project.to_path_buf();
                let tx = tx.clone();
                handles.push(std::thread::spawn(move || {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("thread runtime");
                    barrier.wait();
                    let claimed = runtime.block_on(claim_standby(
                        &dir,
                        &FakeRole::default(),
                        &format!("pending-{round}-{k}"),
                    ));
                    tx.send(claimed.ok().flatten()).expect("send");
                }));
            }
            for handle in handles {
                handle.join().expect("join");
            }
            let received: Vec<Option<String>> = rx.try_iter().collect();
            let hits: Vec<&String> = received.iter().flatten().collect();
            assert!(
                hits.len() <= 1,
                "第 {round} 轮：{THREADS} 个对话有 {} 个领到了同一个工作树：{hits:?}",
                hits.len()
            );
            if let Some(hit) = hits.first() {
                assert_eq!(path_key(hit), path_key(&only.path));
            }
        }
        drop(tx);
        clear_claims_for_test(project);
    }

    /// v0.10.2 需求16：按名字建树（任务步骤备树 `add_named`）——传名传基点；目录已在（同仓库）复用；
    /// 分支在而目录不在（上一轮删了目录、提交还在）检出既有分支；`head_commit` / `branch_merged` 的口径。
    #[test]
    fn named_trees_are_created_reused_and_checked_out() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path();
        clear_claims_for_test(project);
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
        clear_claims_for_test(project);
    }

    /// 同一个名字并发备树（共用组的两步同一时刻派发）：一成一复用，谁也不挂、谁也不报错。
    #[test]
    fn concurrent_named_adds_on_one_repo_settle() {
        let Some(repo) = temp_repo() else {
            return;
        };
        let project = repo.path().to_path_buf();
        clear_claims_for_test(&project);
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
        clear_claims_for_test(&project);
    }
}
