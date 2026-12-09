//! 方案里用到的目录怎么成为项目：校验方案时先只在内存里的那份清单上认清单外的真实目录，方案落地之前才真正登记
//! （登记了就发时间线事件 [`PROJECT_REGISTERED_EVENT`]，接入层按这个名字通知界面重读项目列表）。
//! 另有在会话里发起任务时原样发给主智能体的第一句话怎么取（[`lead_first_message`]）。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出，只搬位置、不改逻辑。

use super::model::*;
use super::prompts;
use super::CommandCenterService;

/// 清单里有没有这个项目（按归一化路径比：斜杠、大小写不同也算同一个）。整个任务层只有这一份。
pub(super) fn known_project(projects: &[KnownProject], path: &str) -> bool {
    let wanted = normalize_path(path);
    projects.iter().any(|p| normalize_path(&p.path) == wanted)
}

/// 时间线事件：方案用到的目录登记成了项目。接入层按这个名字通知界面重读项目列表（`commands/command_center.rs`），
/// 名字只写在这一处。
pub(crate) const PROJECT_REGISTERED_EVENT: &str = "project_registered";

/// 分派者写的一个目录能不能当项目用：必须是完整路径、而且本机真实存在。能的话给出它的规范路径
/// （斜杠 / 大小写和登记簿里的一致）与目录名。只读文件系统、不写任何东西——校验方案时拿它试。
/// 会碰文件系统，放阻塞线程池。
pub(crate) fn existing_dir(raw: &str) -> Option<KnownProject> {
    let path = std::path::Path::new(raw);
    if !path.is_absolute() {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok().filter(|p| p.is_dir())?;
    let canonical =
        crate::os_adapter::file_reveal::strip_verbatim_prefix(&canonical.to_string_lossy());
    let name = std::path::Path::new(&canonical)
        .file_name()?
        .to_string_lossy()
        .into_owned();
    Some(KnownProject {
        path: canonical,
        name,
    })
}

/// 把分派者写的一个目录真正登记成项目（登记的是规范路径）。不是完整路径、不存在、不是目录 → `Ok(None)`；
/// 登记簿写不进去 → `Err`（调用方不能当作登记成功）。不取消隐藏。会写文件，放阻塞线程池。
pub(crate) fn register_existing_dir(raw: &str) -> Result<Option<RegisteredDir>, String> {
    let Some(entry) = existing_dir(raw) else {
        return Ok(None);
    };
    crate::project::register_project(&entry.path, false)
        .map_err(|e| format!("「{}」{e}", entry.name))?;
    let hidden = crate::project::encode_project_path(&entry.path);
    Ok(Some(RegisteredDir {
        hidden: crate::hub::is_project_hidden(&hidden).unwrap_or(false),
        entry,
    }))
}

/// 登记下来的目录，和它在不在用户的隐藏清单里。
#[derive(Debug)]
pub(crate) struct RegisteredDir {
    pub entry: KnownProject,
    pub hidden: bool,
}

/// 在会话里发起任务时，原样发给主智能体的第一句话（v0.10.0 需求2 装包后第八轮反馈第 3 条）：`first_message`
/// 给了、且去掉首尾空白后还有字，就用它（去掉首尾空白）；没给、或者只有空白，就是任务目标 `goal`。
pub(crate) fn lead_first_message(goal: &str, first_message: Option<&str>) -> String {
    first_message
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or(goal)
        .to_string()
}

impl CommandCenterService {
    /// 校验方案之前：方案里写了清单外的目录、任务没限定项目范围、而且那是本机真实存在的目录 → 先只在
    /// **内存里的这份清单**上认它（规范路径 + 目录名），让方案过得了校验。这时什么都不登记：方案可能
    /// 因为别的原因过不了、三次都没过、或任务在等方案时被取消——方案没被采用，就不动用户的登记簿。
    /// 真正登记在方案落地之前（[`Self::register_new_projects`]）。
    ///
    /// （v0.10.0 装包后第七轮反馈第 3 条，用户裁决：「自动登记」——公司实测里为了用新目录，只能在每一步
    /// 指令里写绝对路径。）限定了范围的任务不认清单外的目录（范围是用户划的线）；不是完整路径、或目录
    /// 不存在 → 不认，照旧由方案校验打回。
    pub(super) async fn admit_new_projects(
        &self,
        task: &Task,
        doc: &prompts::PlanDoc,
        projects: &mut Vec<KnownProject>,
    ) {
        if !task.project_scope.is_empty() {
            return;
        }
        for step in &doc.steps {
            let raw = step.project.trim().to_string();
            if raw.is_empty() || known_project(projects, &raw) {
                continue;
            }
            let Ok(Some(entry)) = tokio::task::spawn_blocking(move || existing_dir(&raw)).await
            else {
                continue;
            };
            // 目录是真的，只是分派者的写法和清单里已有的差个大小写 / 斜杠。
            if known_project(projects, &entry.path) {
                continue;
            }
            projects.push(entry);
        }
    }

    /// 方案过了校验、就要落地：把它用到的、任务清单里没有的目录真正登记成项目。登记不成（登记簿写不
    /// 进去）就报错，这一版方案不落地——不能时间线写着「已登记」、重启后项目列表里却没有它。
    /// 用户隐藏过的项目不取消隐藏：任务照常在它里面执行，左栏里不显示，时间线里写明。
    /// 返回要记进任务可用项目清单的条目（之后的重新分派、安排下一批也认得）；没有要登记的就原样返回。
    pub(super) async fn register_new_projects(
        &self,
        task: &Task,
        doc: &prompts::PlanDoc,
        listed: &[KnownProject],
    ) -> Result<Vec<KnownProject>, String> {
        if !task.project_scope.is_empty() {
            return Ok(Vec::new());
        }
        let mut wanted: Vec<String> = Vec::new();
        for step in &doc.steps {
            let raw = step.project.trim();
            if !raw.is_empty() && !known_project(listed, raw) && !wanted.iter().any(|w| w == raw) {
                wanted.push(raw.to_string());
            }
        }
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let mut fresh: Vec<KnownProject> = Vec::new();
        let mut kept_hidden: Vec<String> = Vec::new();
        for raw in wanted {
            // 目录不存在 / 不是完整路径：校验那一关就过不了，走不到这里；真走到这里就当登记不成。
            let missing = format!("「{}」不是本机存在的目录", raw.trim());
            let registered = tokio::task::spawn_blocking(move || register_existing_dir(&raw))
                .await
                .map_err(|e| format!("登记项目时后台任务异常结束：{e}"))??;
            let Some(registered) = registered else {
                return Err(missing);
            };
            if registered.hidden {
                kept_hidden.push(registered.entry.name.clone());
            }
            fresh.push(registered.entry);
        }
        // 记进任务的可用项目清单：之后的重新分派、安排下一批也认得它。
        let task_id = task.id.clone();
        let stored = fresh.clone();
        self.db(move |s| s.add_known_projects(&task_id, &stored))
            .await
            .map_err(|e| format!("把自动登记的项目记进任务失败：{e}"))?;
        if !kept_hidden.is_empty() {
            let _ = self
                .push_event(NewEvent::new(
                    &task.id,
                    None,
                    "project_kept_hidden",
                    format!(
                        "方案用到的目录是隐藏着的项目：{}——任务照常在它里面执行，左栏里不显示它",
                        kept_hidden.join("、")
                    ),
                    None,
                    self.now(),
                ))
                .await;
        }
        // 时间线只写这次真正新登记的。
        let names: Vec<&str> = fresh
            .iter()
            .filter(|p| !kept_hidden.iter().any(|h| h == &p.name))
            .map(|p| p.name.as_str())
            .collect();
        if !names.is_empty() {
            let _ = self
                .push_event(NewEvent::new(
                    &task.id,
                    None,
                    PROJECT_REGISTERED_EVENT,
                    format!("方案用到的目录已登记成项目：{}", names.join("、")),
                    None,
                    self.now(),
                ))
                .await;
        }
        Ok(fresh)
    }
}
