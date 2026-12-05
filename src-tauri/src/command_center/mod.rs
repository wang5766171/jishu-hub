//! v0.10.0 需求2：任务指挥台——对外门面。
//!
//! 任务层不依赖任何界面框架类型。接入层（`commands/command_center.rs`）只需：
//! - 构造 [`CommandCenterService`]：给它档案库 [`Store`]、[`TurnLauncher`] 的
//!   实现、事件出口（闭包）、分派者的工作目录；然后 [`CommandCenterService::start`]；
//! - 在会话事件的必经之路上调用 [`CommandCenterService::on_events`]（事件门）；
//! - 把 Tauri 命令转成这里的方法。查询类是同步的（阻塞 IO 由命令层放进
//!   阻塞线程池）；动作类是异步的，内部的 IO 已经自己放进了阻塞线程池。
//!
//! 各文件：
//!
//! | 文件 | 放什么 |
//! | --- | --- |
//! | `model` | 数据类型与纯函数（serde，跨端 snake_case） |
//! | `store` | 全局任务档案库（SQLite）；表结构与版本迁移在 `schema` |
//! | `prompts` | 分派者 / 执行者提示词、JSON 提取、方案校验 |
//! | `launcher` | 与会话运行时的接缝：拉起回合的 trait、计时器、回合追踪与事件吸收、请分派者答一件事 |
//! | `service` | 运行态、事件门、巡检循环、启动恢复；只读查询在 `queries`，恢复的落库在 `recover` |
//! | `settings` | 指挥台设置的来源：插件配置面（插件中心「任务指挥台」卡）→ [`model::CcSettings`] |
//! | `engine` | 调度、步骤执行、复核、恢复 |
//! | `caretaker` | 看护巡检（疑似卡住） |
//! | `approval` | 三档审批路由 |
//! | `risk` | 执行者请求的风险分级（全托管下高风险操作转人工） |
//! | `confirm` | 方案确认门（方案先确认再执行） |
//! | `plan_build` | 方案落地的纯计算：方案变步骤行、改写方案怎么并、作废请求 |
//! | `batches` | 任务批次（任务批次）：批次的数据类型、任务状态取哪些步骤来推、批次行读写、安排下一批的事务 |
//! | `batch` | 安排下一批在服务侧的流程：请分派者出方案、方案落地、走不通时收场 |
//! | `batch_prompts` | 批次之间共享上下文的两段提示词：给分派者的「前面的批次」、给执行者的「前情」 |
//! | `decision` | 执行者请求的裁决写法（`Decision`） |
//! | `admin` | 档案库整理与任务收尾：删除已结束的任务、找需要处理的任务、列表附带项目路径 |
//! | `task_state` | 任务行的生命周期写入（比较后再写的状态迁移、一步到位的取消、只动一列的更新） |
//!
//! 本文件除门面外放两组成对的流程：**请分派者出方案**（新任务拆步、改写方案、方案
//! 落库；安排下一批走同一个重试循环，专属的两头在 `batch.rs`）和**任务级操作 / 人的
//! 介入**（建任务、重新分派、取消、打断、推进、重试、跳过、改审批档）。方案怎么变成
//! 步骤行在 `plan_build.rs`。
//!
//! 方案落地是「方案先确认再执行」（R1 甲，`confirm.rs`）的状态源头：任务没勾
//! 「自动执行」时，方案一落库任务就写成 `Confirming`，要等人点「开始执行」。
//!
//! 从异步结果写回任务行（方案、放弃、重新分派）一律「比较后再写」（D1）：等分派者
//! 回话的这几分钟里任务可能被取消 / 删除，落地那一刻以任务**此刻**的状态为准——
//! 只有还在分派中的任务才接方案；取消之后也不再为它去问分派者。

mod admin;
mod approval;
pub(crate) mod artifacts;
mod batch;
mod batch_prompts;
mod batches;
mod caretaker;
mod confirm;
mod decision;
mod engine;
mod handle;
pub mod launcher;
pub mod model;
mod plan_build;
pub mod prompts;
mod queries;
mod recover;
pub mod risk;
// 项目扫描（内置智能体那一侧）要只读地读标记，命令层的启动要档案库的路径：对 crate 内开放。
pub(crate) mod schema;
mod service;
pub(crate) mod settings;
pub mod store;
pub mod talk;
mod task_state;

#[cfg(test)]
mod tests;

pub use artifacts::StepToolCalls;
pub use batches::*;
pub use launcher::{BoxFut, InteractionValue, SendRequest, SendResult, TurnLauncher};
pub use model::*;
pub use service::{CommandCenterService, EngineTurnView, LeadTurnStarted};
pub use store::Store;

use std::collections::HashMap;
use std::sync::Arc;

use batch::DispatchJob;
use engine::{executor_agent, new_token, settled_step, step_event};
use launcher::{AskTurn, Role, DISPATCH_TIMEOUT_ERR};
use plan_build::{
    allocate_step_id, close_step_requests, merge_replan, plan_summary, steps_from_plan, ReplanMerge,
};
use prompts::PlannedStep;

/// 出方案最多请分派者 3 次。
pub(crate) const MAX_PLAN_TRIES: u32 = 3;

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

// ── 请分派者做事 ────────────────────────────────────────────────────────

impl CommandCenterService {
    /// 校验方案之前：方案里写了清单外的目录、任务没限定项目范围、而且那是本机真实存在的目录 → 先只在
    /// **内存里的这份清单**上认它（规范路径 + 目录名），让方案过得了校验。这时什么都不登记：方案可能
    /// 因为别的原因过不了、三次都没过、或任务在等方案时被取消——方案没被采用，就不动用户的登记簿。
    /// 真正登记在方案落地之前（[`Self::register_new_projects`]）。
    ///
    /// （v0.10.0 装包后第七轮反馈第 3 条，用户裁决：「自动登记」——公司实测里为了用新目录，只能在每一步
    /// 指令里写绝对路径。）限定了范围的任务不认清单外的目录（范围是用户划的线）；不是完整路径、或目录
    /// 不存在 → 不认，照旧由方案校验打回。
    async fn admit_new_projects(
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
    async fn register_new_projects(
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

    /// 新建任务：入库后立刻返回（状态「分派中」），拆步在后台进行；方案到达
    /// 或失败都会写时间线并经事件出口通知。
    pub async fn create_task(self: &Arc<Self>, req: CreateTaskRequest) -> Result<Task, String> {
        let task = self
            .insert_new_task(
                req,
                TaskStatus::Dispatching,
                "任务已创建，正在请分派者拆分步骤".to_string(),
            )
            .await?;
        let me = Arc::clone(self);
        let id = task.id.clone();
        self.spawn_job(async move {
            let _ = me.run_dispatch(id, DispatchJob::Initial).await;
        });
        Ok(task)
    }

    /// 在会话里发起任务（v0.10.0 装包后第七轮反馈第 1 条，用户原话：「可以通过会话直接发起任务」；裁决：
    /// 「是取默认值，只是现在任务发起有做什么和验收标准，如果用户的会话中提炼不出验收标准，agent需要问一下
    /// 用户，用户可以让选择不填」）：任务以「待分派」建好（验收标准还没有），`message` 直接发给主智能体——
    /// 它是这条会话的第一句，人看得见、答话实时可见。主智能体定了验收标准（自己定，或问过用户）后带回
    /// 动作块（`talk::TalkAction::Plan`），引擎才记下验收标准、请它出方案（`talk::finish_lead_reply`）。
    ///
    /// `message` 可以和目标（`req.goal`）不是同一句（第八轮反馈第 3 条：发起页是常规会话页的输入框，
    /// 那句话里可能带附件说明、点名的技能）——目标是要做成什么，`message` 是原样发给主智能体的话。
    pub async fn start_task_from_conversation(
        self: &Arc<Self>,
        req: CreateTaskRequest,
        message: &str,
    ) -> Result<Task, String> {
        let message = message.trim();
        if message.is_empty() {
            return Err("先说说想完成什么".to_string());
        }
        let task = self
            .insert_new_task(
                req,
                TaskStatus::Pending,
                "任务已创建，主智能体正在定验收标准、准备出方案".to_string(),
            )
            .await?;
        let me = Arc::clone(self);
        let id = task.id.clone();
        let first = message.to_string();
        self.spawn_job(async move {
            me.open_lead_conversation(&id, &first).await;
        });
        Ok(task)
    }

    /// 把一个新任务写进档案库（`status`：一建好就是什么状态；时间线一句话后面带上审批档）。
    async fn insert_new_task(
        &self,
        req: CreateTaskRequest,
        status: TaskStatus,
        created: String,
    ) -> Result<Task, String> {
        req.validate()?;
        let now = self.now();
        let title = req.draft_title();
        let clean = |value: &Option<String>| {
            value
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        // 执行模型要「服务商 + 模型名」成对才作数（v0.10.0 公司实测反馈轮第 3 / 4 条）：只给一半
        // 按没给处理，这个任务照旧跟随全局激活模型。
        let executor_model = clean(&req.executor_provider).zip(clean(&req.executor_model));
        let task = Task {
            id: uuid::Uuid::new_v4().simple().to_string(),
            title,
            goal: req.goal.trim().to_string(),
            acceptance: clean(&req.acceptance),
            project_scope: req
                .project_scope
                .iter()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect(),
            tier: req.tier,
            status,
            dispatcher_agent_id: req.dispatcher_agent_id.trim().to_string(),
            dispatcher_provider: clean(&req.dispatcher_provider),
            dispatcher_model: clean(&req.dispatcher_model),
            dispatcher_session_id: None,
            executor_agent_id: clean(&req.executor_agent_id),
            executor_provider: executor_model.as_ref().map(|m| m.0.clone()),
            executor_model: executor_model.map(|m| m.1),
            plan_summary: None,
            auto_run: req.auto_run,
            created_at: now,
            updated_at: now,
            finished_at: None,
        };
        let context = TaskContext {
            known_projects: req.known_projects,
            known_agents: req.known_agents,
        };
        let event = NewEvent::new(
            &task.id,
            None,
            "task_created",
            format!("{created}（审批档：{}）", task.tier.label()),
            None,
            now,
        );
        let stored = task.clone();
        let written = self
            .db(move |s| {
                s.insert_task(&stored, &context)?;
                s.add_event(&event)?
                    .ok_or_else(|| "任务没能写入档案库".to_string())
            })
            .await?;
        self.emit_event(&written);
        Ok(task)
    }

    /// 在会话里发起的任务：把用户那句话发给主智能体（新会话）。和人在分派者会话里说话同样对待——
    /// 附上任务现状块（这时它写的是「验收标准由你定，事项明确就直接交出方案动作」），回放时这一块不给人看；主智能体答完
    /// 引擎照 `talk::finish_lead_reply` 读它的动作块。没能发出去：任务留着，时间线写明原因。
    pub(super) async fn open_lead_conversation(self: Arc<Self>, task_id: &str, message: &str) {
        let wanted = task_id.to_string();
        let Ok(task) = self.db(move |s| s.get_task(&wanted)).await else {
            return;
        };
        let block = talk::talk_context_block(&task, &[]);
        let key = engine::new_pending_key();
        self.begin_lead_turn_new_session(&task.id, &key).await;
        let sent = self
            .launcher
            .send(SendRequest {
                agent_id: task.dispatcher_agent_id.clone(),
                project_path: self.lead_workspace().project_path,
                session_id: None,
                pending_key: Some(key.clone()),
                message: format!("{message}\n\n{block}"),
                provider: task.dispatcher_provider.clone(),
                model: task.dispatcher_model.clone(),
                keep_session_model: false,
            })
            .await;
        match sent {
            Ok(sent) => {
                // 运行时没有用预分配的临时键、另起了一个会话号：改追踪它（回音按它来）。
                if sent.session_key != key {
                    self.drop_session(&key);
                    self.track(&sent.session_key, &task.id, None, Role::Dispatcher, false);
                }
            }
            Err(e) => {
                self.drop_session(&key);
                self.release_lead_turn(&task.id);
                let _ = self
                    .push_event(NewEvent::new(
                        &task.id,
                        None,
                        "talk_failed",
                        format!(
                            "没能把这句话发给主智能体：{}。可以在看板里删除这个任务后重新发起",
                            engine::plain_error(&e)
                        ),
                        None,
                        self.now(),
                    ))
                    .await;
            }
        }
    }

    /// 重新分派：给一句话，分派者改写**最新批次**的方案（D2）。规则见 [`Self::apply_replan`]。
    /// 已完成 / 已取消的任务不能重新分派——要在它上面继续做，安排下一批（`add_batch`）。
    pub async fn replan_task(
        self: &Arc<Self>,
        task_id: &str,
        instruction: &str,
    ) -> Result<Task, String> {
        let instruction = instruction.trim();
        if instruction.is_empty() {
            return Err("重新分派时要写一句调整要求".to_string());
        }
        let wanted = task_id.to_string();
        let mut task = self.db(move |s| s.get_task(&wanted)).await?;
        if task.status == TaskStatus::Done {
            return Err(format!(
                "{ERR_TASK_DONE}任务已完成，不能再重新分派；要在这个任务上继续做，请安排下一批"
            ));
        }
        if task.status == TaskStatus::Cancelled {
            return Err(
                "任务已取消，不能再重新分派；要在这个任务上继续做，请安排下一批".to_string(),
            );
        }
        let now = self.now();
        let seen = task.status;
        task.status = TaskStatus::Dispatching;
        task.updated_at = now;
        let event = NewEvent::new(
            &task.id,
            None,
            "replan_requested",
            format!("已要求分派者调整方案：{instruction}"),
            None,
            now,
        );
        let stored = task.clone();
        // 比较后再写（D1）：读任务与写回之间，它可能刚被取消 / 完成。
        let written = self
            .db(move |s| s.transition_task(&stored, &[seen], Some(&event)))
            .await?;
        let Some(written) = written else {
            let id = task.id.clone();
            return Err(self.landing_refused(&id, "这次分派").await);
        };
        self.emit_event(&written);
        let id = task.id.clone();
        self.clone()
            .run_dispatch(id, DispatchJob::Replan(instruction.to_string()))
            .await
    }

    /// 请分派者出方案并落地。三种来路（[`DispatchJob`]）共用同一个重试循环：方案无效时
    /// 带着纠正说明重出，最多 [`MAX_PLAN_TRIES`] 次；超时不重试（那一轮还在跑）。
    /// 安排下一批专属的方案落地与放弃收场在 `batch.rs`。
    pub(super) async fn run_dispatch(
        self: Arc<Self>,
        task_id: String,
        job: DispatchJob,
    ) -> Result<Task, String> {
        // 整段拿着发言权：读现状 → 问（可能重试几次）→ 方案入库。排在后面的话（用户说话 /
        // 处置）要等方案落了地才发得出去，看到的才是新方案。
        let permit = self.dispatcher_permit(&task_id).await;
        let loaded = self
            .db({
                let task_id = task_id.clone();
                move |s| {
                    let task = s.get_task(&task_id)?;
                    let context = s.load_task_context(&task_id)?;
                    let steps = s.list_steps(&task_id)?;
                    let batches = s.list_batches(&task_id)?;
                    Ok((task, context, steps, batches))
                }
            })
            .await;
        let (task, context, all_steps, batches) = loaded?;
        // 方案里写了清单外的目录时，校验前先在这份内存清单上认它（admit_new_projects），所以可变；真正登记
        // 要等方案过了校验（register_new_projects），到那时按任务清单里原有的那份（`listed`）判断哪些是新目录。
        let listed: Vec<KnownProject> =
            prompts::projects_in_scope(&context.known_projects, &task.project_scope)
                .into_iter()
                .cloned()
                .collect();
        let mut projects: Vec<KnownProject> = listed.clone();
        // 任务限定了项目范围：清单是封闭的，清单外的目录不自动登记。
        let projects_locked = !task.project_scope.is_empty();
        let default_executor = task.executor_agent_id.clone().unwrap_or_default();
        // 重新分派只动最新批次：给它看的、要它合并的都是最新批次的步骤；新步骤的 id 却
        // 不能和任何批次的撞（任务批次）。
        let latest_no = all_steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
        let current: Vec<Step> = all_steps
            .iter()
            .filter(|s| s.batch_no == latest_no)
            .cloned()
            .collect();
        let all_ids: Vec<String> = all_steps.iter().map(|s| s.id.clone()).collect();
        let prior = batch::PriorBatches::new(&batches, &all_steps);
        let (kind, batch_no) = match &job {
            DispatchJob::Initial => (DispatcherTurn::DISPATCH, None),
            DispatchJob::Replan(_) => (DispatcherTurn::REPLAN, None),
            DispatchJob::Batch { batch_no } => (DispatcherTurn::BATCH, Some(*batch_no)),
        };
        let batch_instruction = match batch_no {
            None => None,
            Some(no) => Some(
                batches
                    .iter()
                    .find(|b| b.no == no)
                    .and_then(|b| b.instruction.clone())
                    .ok_or_else(|| format!("第 {no} 批的安排已经撤回"))?,
            ),
        };
        let mut corrective: Option<String> = None;
        let mut last_error = String::new();
        let mut plan: Option<(Vec<PlannedStep>, String)> = None;
        let mut attempts = 0;
        for try_no in 1..=MAX_PLAN_TRIES {
            attempts = try_no;
            // 任务还在等方案吗？等方案的这几分钟里人可能取消了 / 删了（D1）。
            if !self.still_dispatching(&task.id).await? {
                let id = task.id.clone();
                return Err(self.landing_refused(&id, "这次分派").await);
            }
            let prompt = match &job {
                DispatchJob::Initial => prompts::dispatch_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    &projects,
                    projects_locked,
                    &default_executor,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
                DispatchJob::Replan(text) => prompts::replan_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    text,
                    &current,
                    &projects,
                    projects_locked,
                    &default_executor,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
                DispatchJob::Batch { batch_no } => batch_prompts::batch_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    batch_instruction.as_deref().unwrap_or_default(),
                    &prior.records(*batch_no),
                    &projects,
                    projects_locked,
                    &default_executor,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
            };
            let failure = match self
                .ask_dispatcher_holding(&permit, &task.id, kind, None, move |_, _| AskTurn {
                    prompt,
                    recorded_prompt: None,
                })
                .await
            {
                Err(e) => {
                    corrective = None;
                    Some(e)
                }
                Ok(text) => {
                    let checked = match prompts::parse_plan(&text) {
                        Some(doc) => {
                            // 方案里写了清单外的目录：本机真实存在的先只在内存清单上认它，再按（可能扩大了的）清单校验。
                            self.admit_new_projects(&task, &doc, &mut projects).await;
                            prompts::validate_plan(
                                &doc,
                                &prompts::PlanContext {
                                    projects: &projects,
                                    known_agents: &context.known_agents,
                                    projects_locked,
                                },
                            )
                        }
                        None => Err("输出里没有 JSON 对象".to_string()),
                    };
                    match checked {
                        Ok(validated) => {
                            plan = Some((validated, text));
                            None
                        }
                        Err(reason) => {
                            corrective = Some(reason.clone());
                            Some(reason)
                        }
                    }
                }
            };
            let Some(error) = failure else { break };
            let give_up = try_no == MAX_PLAN_TRIES || error == DISPATCH_TIMEOUT_ERR;
            last_error = error.clone();
            // 时间线写不进去 = 任务已经关上（取消 / 删除）：到此为止，不再重试。
            let noted = self
                .push_event(NewEvent::new(
                    &task.id,
                    None,
                    "dispatch_failed",
                    format!(
                        "第 {try_no} 次没有拿到可执行的方案：{error}{}",
                        if give_up { "" } else { "，正在重试" }
                    ),
                    None,
                    self.now(),
                ))
                .await?;
            if noted.is_none() {
                let id = task.id.clone();
                return Err(self.landing_refused(&id, "这次分派").await);
            }
            if give_up {
                break;
            }
        }
        let Some((validated, text)) = plan else {
            match &job {
                DispatchJob::Batch { batch_no } => {
                    self.batch_gave_up(&task, *batch_no, &last_error, attempts)
                        .await
                }
                _ => {
                    self.dispatch_gave_up(&task, &all_steps, &last_error, attempts)
                        .await
                }
            }
            return Err(if last_error.is_empty() {
                "没有拿到可执行的方案".to_string()
            } else {
                last_error
            });
        };
        // 记下这一版方案（装包后第四轮反馈：方案要在会话里直接看到）：读分派者会话时据此认出这一条回复
        // 是落了地的方案，画成方案卡片；没通过校验的尝试没有记录，不给人看。
        let (batch_no, reason, adjusted) = match &job {
            DispatchJob::Initial => (latest_no, None, false),
            DispatchJob::Replan(text) => (latest_no, Some(text.trim().to_string()), true),
            DispatchJob::Batch { batch_no } => (*batch_no, batch_instruction.clone(), false),
        };
        let parsed = prompts::parse_plan(&text);
        // 方案就要落地：它用到的、清单外的目录这时才真正登记成项目。登记不成这一版方案不落地。
        if let Some(doc) = &parsed {
            if let Err(error) = self.register_new_projects(&task, doc, &listed).await {
                let reason = format!("方案用到的目录没能登记成项目：{error}");
                self.close_dispatch(
                    &task,
                    if all_steps.is_empty() {
                        TaskStatus::Attention
                    } else {
                        task_status_of(&all_steps)
                    },
                    if all_steps.is_empty() {
                        format!("{reason}。处理后可以重新分派")
                    } else {
                        format!("方案没有改动：{reason}")
                    },
                )
                .await;
                return Err(error);
            }
        }
        // 记录随方案在同一个事务里落地：界面一看到任务离开「分派中」就会重读会话，晚一步写的记录赶不上。
        let record = parsed.map(|doc| {
            serde_json::json!({
                "plan": doc,
                "batch_no": batch_no,
                "reason": reason,
                "adjusted": adjusted,
            })
        });
        match job {
            DispatchJob::Initial => {
                self.apply_initial_plan(task, &validated, &text, record.as_ref())
                    .await
            }
            DispatchJob::Replan(_) => {
                self.apply_replan(
                    task,
                    current,
                    &all_steps,
                    &all_ids,
                    &validated,
                    record.as_ref(),
                )
                .await
            }
            DispatchJob::Batch { batch_no } => {
                self.apply_batch_plan(task, batch_no, &all_steps, &validated, record.as_ref())
                    .await
            }
        }
    }

    /// 出方案失败收场：没有步骤的任务转「需要处理」；已有步骤的按步骤重算
    /// （原方案保持不变）。
    async fn dispatch_gave_up(&self, task: &Task, steps: &[Step], error: &str, tries: u32) {
        let timed_out = error == DISPATCH_TIMEOUT_ERR;
        let advice = "。可以修改目标后重新分派，或换一个分派模型";
        if steps.is_empty() {
            let text = if timed_out {
                format!("等待分派者回应超时，任务需要处理{advice}")
            } else {
                format!("连续 {tries} 次都没有拿到可执行的方案：{error}{advice}")
            };
            self.close_dispatch(task, TaskStatus::Attention, text).await;
        } else {
            let text = if timed_out {
                "等待分派者回应超时，方案没有改动".to_string()
            } else {
                format!("连续 {tries} 次都没能调整方案：{error}；原方案保持不变")
            };
            self.close_dispatch(task, task_status_of(steps), text).await;
        }
    }

    /// 分派收场（出方案失败、方案登记不成项目都走这里）：写一条 `dispatch_gave_up`，任务转到 `status`。
    /// 比较后再写（D1）：只有还在分派中的任务才转过去；等方案的这几分钟里被取消 / 删除的，什么都不写。
    async fn close_dispatch(&self, task: &Task, status: TaskStatus, text: String) {
        let now = self.now();
        let mut next = task.clone();
        next.status = status;
        next.updated_at = now;
        let event = NewEvent::new(&task.id, None, "dispatch_gave_up", text, None, now);
        if let Ok(Some(written)) = self
            .db(move |s| s.transition_task(&next, &[TaskStatus::Dispatching], Some(&event)))
            .await
        {
            self.emit_event(&written);
        }
    }

    /// 任务此刻是否还在等分派者的方案。
    async fn still_dispatching(&self, task_id: &str) -> Result<bool, String> {
        let wanted = task_id.to_string();
        Ok(self
            .db(move |s| s.task_status(&wanted))
            .await?
            .is_some_and(|status| status == TaskStatus::Dispatching))
    }

    /// 异步结果落地时任务已经不在期待的状态：说清楚它现在怎么了（给界面的错误）。
    async fn landing_refused(&self, task_id: &str, what: &str) -> String {
        let wanted = task_id.to_string();
        let current = self.db(move |s| s.task_status(&wanted)).await;
        match current {
            Ok(Some(TaskStatus::Cancelled)) => format!("任务已取消，{what}作废"),
            Ok(Some(TaskStatus::Done)) => {
                format!("{ERR_TASK_DONE}任务已完成，{what}作废")
            }
            Ok(None) => format!("任务已被删除，{what}作废"),
            _ => format!("任务的状态刚刚变了，{what}作废；请刷新后再试"),
        }
    }

    /// 新任务的方案落地：步骤入库（都是排队中，落进第 1 批），任务标题取方案里的标题。
    pub(super) async fn apply_initial_plan(
        &self,
        task: Task,
        plan: &[PlannedStep],
        dispatcher_output: &str,
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let mut used: Vec<String> = Vec::new();
        let mut real: HashMap<String, String> = HashMap::new();
        for p in plan {
            let id = allocate_step_id(&task.id, &p.id, &mut used, 1);
            real.insert(p.id.clone(), id);
        }
        let steps = steps_from_plan(
            &task.id,
            plan,
            &|plan_id: &str| real.get(plan_id).cloned().unwrap_or_default(),
            1,
            1,
            now,
        );
        let mut next = task;
        if let Some(title) = prompts::parse_plan(dispatcher_output).and_then(|doc| doc.title) {
            let title = title.trim().to_string();
            if !title.is_empty() {
                next.title = title;
            }
        }
        next.plan_summary = Some(plan_summary(&steps));
        // R1：没勾「自动执行」时方案落地 ≠ 开始执行，任务停在「方案待确认」；勾了的直接开始
        // （v0.10.0 公司实测反馈轮第 1 条：按任务记，不再是一个全局开关）。
        let awaiting = !next.auto_run;
        next.status = confirm::status_after_plan(!next.auto_run, &steps, false);
        next.updated_at = now;
        let listing = steps
            .iter()
            .map(|s| format!("{}. {}", s.position, s.title))
            .collect::<Vec<_>>()
            .join("；");
        let (kind, text) = if awaiting {
            (
                confirm::AWAITING_CONFIRMATION,
                confirm::awaiting_confirmation_text(steps.len(), false),
            )
        } else {
            (
                "plan_ready",
                format!("分派者已给出方案（共 {} 步）：{listing}", steps.len()),
            )
        };
        let mut events = vec![NewEvent::new(&next.id, None, kind, text, None, now)];
        events.extend(talk::plan_record_event(&next.id, record, now));
        let stored = next.clone();
        // 比较后再写（D1）：任务此刻还在分派中才落地；被取消 / 删除的，方案作废。
        let written = self
            .db(move |s| s.apply_plan(&stored, &steps, &[], &[], &events))
            .await?;
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "方案").await);
        };
        self.emit_all(&written);
        Ok(next)
    }

    /// 改写方案落地。取最简单且一致的一条规则：
    /// - **已完成的步骤保持不变**；
    /// - **还没开始的步骤**（排队中 / 就绪）被新方案整体替换：新方案里沿用原
    ///   id 的，内容按新方案改写；没再出现的，删除；新 id，新增；
    /// - **正在执行 / 已打断 / 失败 / 受阻的步骤**原样保留，除非新方案里不再有
    ///   它的 id——那就标记为跳过（执行中的先中止，名下未完结的请求作废）；
    /// - 旧步骤的位置不动，新步骤接在现有最大序号后面（留下的旧步骤在前）；依赖
    ///   按 id 对应。
    ///
    /// 只动**最新批次**（任务批次）：`existing` 是它的步骤，前面批次的步骤不参与合并、
    /// 不会被删或标跳过；`all_steps` 是任务的全部步骤，只用来保证新步骤的 id 与序号
    /// 不和任何批次撞。
    pub(super) async fn apply_replan(
        &self,
        task: Task,
        existing: Vec<Step>,
        all_steps: &[Step],
        all_ids: &[String],
        plan: &[PlannedStep],
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let next_position = all_steps.iter().map(|s| s.position).max().unwrap_or(0) + 1;
        let ReplanMerge {
            insert,
            delete,
            skipped,
            skipped_running,
            events,
        } = merge_replan(&task.id, &existing, plan, all_ids, next_position, now);
        let mut final_steps: Vec<Step> = existing
            .iter()
            .filter(|e| !delete.contains(&e.id) && !skipped.iter().any(|s| s.id == e.id))
            .cloned()
            .collect();
        final_steps.extend(skipped.iter().cloned());
        final_steps.extend(insert.iter().cloned());
        final_steps.sort_by_key(|s| s.position);
        let mut next = task;
        next.plan_summary = Some(plan_summary(&final_steps));
        // R1：新方案里还有没开始的步骤，就再过一次确认门（任务勾了「自动执行」的不再确认）；
        // 已经在跑的照常跑。
        let queued = final_steps
            .iter()
            .filter(|s| s.status == StepStatus::Queued)
            .count();
        next.status = confirm::status_after_plan(!next.auto_run, &final_steps, true);
        next.updated_at = now;
        let stored = next.clone();
        let skipped_ids: Vec<String> = skipped.iter().map(|s| s.id.clone()).collect();
        // 落库后要按 id 清「重启后重新执行」的标记；`delete`（被删的旧步骤 id）本身要交给下面那个
        // 取所有权的闭包，先抄一份。
        let deleted_ids: Vec<String> = delete.clone();
        let mut all_events = events;
        if next.status == TaskStatus::Confirming {
            all_events.push(NewEvent::new(
                &next.id,
                None,
                confirm::AWAITING_CONFIRMATION,
                confirm::awaiting_confirmation_text(queued, true),
                None,
                now,
            ));
        }
        all_events.extend(talk::plan_record_event(&next.id, record, now));
        let written = self
            .db(move |s| s.apply_plan(&stored, &insert, &delete, &skipped, &all_events))
            .await?;
        // 比较后再写（D1）：任务被取消 / 删除了，新方案作废——不中止任何回合。
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "新方案").await);
        };
        self.emit_all(&written);
        // 新方案不再保留的旧步骤行（已经结束的）：连同「重启后重新执行」的标记一起清掉，
        // 免得之后恰好有个同 id 的步骤白白带着这个标记。还在执行中的那些走 `retire_step`，里面一并清。
        for step_id in &deleted_ids {
            self.take_restart_retry(step_id);
        }
        // 先落盘再起副作用：新方案不再保留的执行中步骤，现在才中止。
        for step_id in &skipped_running {
            if let Some(key) = self.tracked_key_for_step(step_id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        for step_id in &skipped_ids {
            self.retire_step(step_id, "新方案不再包含这一步，请求作废", now, false)
                .await;
        }
        Ok(next)
    }

    fn emit_all(&self, events: &[TaskEvent]) {
        for ev in events {
            self.emit_event(ev);
        }
    }
}

// ── 任务级操作与人的介入 ────────────────────────────────────────────────

impl CommandCenterService {
    /// 取消任务：中止执行中的回合（尽力而为），未到终态的步骤全部转「已取消」，
    /// 未完结的请求作废。之后这个任务的会话不再归指挥台管。
    pub async fn cancel_task(self: &Arc<Self>, task_id: &str) -> Result<(), String> {
        let now = self.now();
        let event = NewEvent::new(
            task_id,
            None,
            "task_cancelled",
            "任务已取消，执行中的步骤已中止".to_string(),
            None,
            now,
        );
        // 先把终态一步落库（D1）：步骤、请求、任务行、时间线在一个事务里。落库之后
        // 任务不再有任何活着的步骤——并发的方案落地会被比较挡下，巡检也不会再拉起。
        let wanted = task_id.to_string();
        let cancelled = self
            .db(move |s| s.cancel_task(&wanted, &event, now))
            .await?;
        let Some(cancelled) = cancelled else {
            return Ok(()); // 已经取消了（并发点了两次）
        };
        // 再做副作用：按追踪表中止这个任务名下的执行者回合（落库前刚拉起的也在表里）。
        self.abort_task_turns(task_id).await;
        self.emit_event(&cancelled.event);
        self.forget_task(
            task_id,
            &cancelled.cancelled_steps,
            &cancelled.closed_requests,
        );
        Ok(())
    }

    /// 中止一个任务名下所有还在追踪的执行者回合（尽力而为）。
    pub(super) async fn abort_task_turns(&self, task_id: &str) {
        let keys: Vec<String> = {
            let rt = self.lock_rt();
            rt.sessions
                .iter()
                .filter(|(_, t)| t.task_id == task_id && t.role == Role::Executor)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for key in keys {
            self.mark_abort_requested(&key);
            let _ = self.launcher.abort(key).await;
        }
    }

    /// 打断：中止该会话当前回合，步骤转「已打断」，已有产出保留（D2 / §3.5）。
    pub async fn interrupt_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        if step.status != StepStatus::Running {
            return Err(format!(
                "只有执行中的步骤可以打断（现在是「{}」）",
                step.status.label()
            ));
        }
        // S5：回合还没产出任何事件（指令还在路上、会话只是预登记）时中止送不到。
        // 那就把「要打断」记在追踪上，回合一有动静再送；在那之前这条追踪不能撤。
        let mut deferred = false;
        let notified = match self.tracked_key_for_step(&step.id) {
            Some(key) if self.turn_has_started(&key) == Some(false) => {
                self.defer_abort(&key);
                deferred = true;
                true
            }
            Some(key) => {
                self.mark_abort_requested(&key);
                self.launcher.abort(key).await.is_ok()
            }
            None => true,
        };
        let now = self.now();
        let mut next = settled_step(&step, StepStatus::Interrupted, Attention::None, now);
        next.error = None;
        let text = if deferred {
            format!(
                "已打断{}，已有产出保留，可推进或重试（这一轮还在启动，一有动静就会停下）",
                step.label()
            )
        } else if notified {
            format!("已打断{}，已有产出保留，可推进或重试", step.label())
        } else {
            format!(
                "已打断{}（没能通知执行者停下，它这一轮可能还在跑），已有产出保留，可推进或重试",
                step.label()
            )
        };
        let event = step_event(&next, "step_interrupted", text, now);
        self.write_step_and_event(&next, event).await?;
        self.retire_step(&step.id, "步骤已打断，请求作废", now, deferred)
            .await;
        Ok(next)
    }

    /// 推进：往执行者会话补一句话。回合进行中走引导插话；否则作为新一轮发送。
    /// 步骤回到运行中，注意标记清掉，尝试次数不变。
    pub async fn advance_step(
        self: &Arc<Self>,
        step_id: &str,
        message: &str,
    ) -> Result<Step, String> {
        let message = message.trim();
        if message.is_empty() {
            return Err("推进时要写一句话".to_string());
        }
        let wanted = step_id.to_string();
        let (step, task) = self.db(move |s| s.get_step_with_task(&wanted)).await?;
        let now = self.now();
        let agent_id = executor_agent(&step, &task);
        match step.status {
            StepStatus::Running => {
                let live_key = self
                    .tracked_key_for_step(&step.id)
                    .filter(|key| self.turn_active(key));
                let is_live = live_key.is_some();
                let sent = match live_key {
                    Some(key) => self.launcher.steer(key, message.to_string()).await,
                    None => {
                        self.launch_turn(
                            &step,
                            &agent_id,
                            prompts::follow_up_prompt(&step, message),
                        )
                        .await
                    }
                };
                sent.map_err(|e| {
                    format!("没能把这句话送到执行者：{}", truncate_chars(e.trim(), 300))
                })?;
                // 没有进行中的回合时这句话是作为新一轮发出的：排定的自动重试作废，
                // 免得稍后又发一遍。
                if !is_live {
                    self.set_retrying(&step.id, false);
                }
                let mut next = step.clone();
                if next.attention == Attention::Stuck {
                    next.attention = Attention::None;
                }
                next.suspected_stuck = false;
                next.stuck_since = None;
                next.last_progress_at = Some(now);
                next.updated_at = now;
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已向执行中的{}补了一句话：{message}", step.label()),
                    now,
                );
                self.write_step_and_event(&next, event).await?;
                Ok(next)
            }
            StepStatus::Interrupted | StepStatus::Failed | StepStatus::Blocked => {
                let mut next = step.clone();
                next.status = StepStatus::Running;
                next.attention = Attention::None;
                next.suspected_stuck = false;
                next.stuck_since = None;
                next.lease_token = Some(new_token());
                next.lease_at = Some(now);
                next.started_at = step.started_at.or(Some(now));
                next.last_progress_at = Some(now);
                next.error = None;
                next.finished_at = None;
                next.updated_at = now;
                // 先落库再拉起；拉不起来就退回原状态，不留下「运行中却没人跑」的步骤。
                let stored = next.clone();
                self.db(move |s| s.update_step(&stored)).await?;
                self.set_retrying(&step.id, false);
                let prompt = prompts::follow_up_prompt(&next, message);
                if let Err(e) = self.launch_turn(&next, &agent_id, prompt).await {
                    let original = step.clone();
                    let _ = self.db(move |s| s.update_step(&original)).await;
                    return Err(format!("没能推进：{}", truncate_chars(e.trim(), 300)));
                }
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已推进{}：{message}", step.label()),
                    now,
                );
                let _ = self.push_event(event).await?;
                Ok(next)
            }
            StepStatus::Queued | StepStatus::Ready => {
                Err("这个步骤还没开始执行，不需要推进".to_string())
            }
            other => Err(format!("这个步骤已经「{}」，不能再推进", other.label())),
        }
    }

    /// 重试：步骤重新排队（回到就绪），马上重新执行；尝试与返工计数清零。
    pub async fn retry_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        match step.status {
            StepStatus::Failed | StepStatus::Interrupted | StepStatus::Blocked => {}
            other => {
                return Err(format!(
                    "只有失败、已打断或受阻的步骤可以重试（现在是「{}」）",
                    other.label()
                ))
            }
        }
        let now = self.now();
        let mut next = step.clone();
        next.status = StepStatus::Ready;
        next.attention = Attention::None;
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.lease_token = None;
        next.lease_at = None;
        next.started_at = None;
        next.last_progress_at = None;
        next.attempt = 0;
        next.rework_rounds = 0;
        next.error = None;
        next.finished_at = None;
        next.updated_at = now;
        let event = step_event(
            &next,
            "step_requeued",
            format!("已重新排队{}，马上重新执行", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await?;
        self.set_retrying(&step.id, false);
        self.tick().await;
        let again = step.id.clone();
        self.db(move |s| s.get_step(&again)).await
    }

    /// 跳过：步骤不再执行；依赖它的步骤会标「受阻」等人处理。
    pub async fn skip_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        match step.status {
            StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled => {
                return Err(format!(
                    "这个步骤已经「{}」，不能再跳过",
                    step.status.label()
                ))
            }
            _ => {}
        }
        if step.status == StepStatus::Running {
            if let Some(key) = self.tracked_key_for_step(&step.id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        let now = self.now();
        let mut next = settled_step(&step, StepStatus::Skipped, Attention::None, now);
        next.error = None;
        let event = step_event(
            &next,
            "step_skipped",
            format!("已跳过{}", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await?;
        self.retire_step(&step.id, "步骤已跳过，请求作废", now, false)
            .await;
        Ok(next)
    }

    /// 写回步骤（不带租约条件——这是人的直接操作）并追加一条时间线。
    async fn write_step_and_event(&self, step: &Step, event: NewEvent) -> Result<(), String> {
        let stored = step.clone();
        let written = self
            .db(move |s| {
                s.update_step(&stored)?;
                s.add_event(&event)
            })
            .await?;
        if let Some(written) = written {
            self.emit_event(&written);
        }
        Ok(())
    }

    /// 步骤被人停下（打断 / 跳过）之后：作废它名下未完结的请求，取消排定的自动
    /// 重试和「重启后重新执行」的标记，并停止追踪它的会话——除非 `keep_session`：S5 的
    /// 延迟打断还要靠这条追踪把中止送到一个尚未开始的回合，等回合结束由巡检撤掉。
    async fn retire_step(&self, step_id: &str, reason: &str, now: i64, keep_session: bool) {
        let closed = {
            let step_id = step_id.to_string();
            let reason = reason.to_string();
            self.db(move |s| close_step_requests(s, &step_id, &reason, now))
                .await
        }
        .unwrap_or_default();
        if !keep_session {
            self.untrack_step(step_id);
        }
        self.set_retrying(step_id, false);
        self.take_restart_retry(step_id);
        self.forget_requests(&closed);
    }

    /// 请求作废 / 结束之后：清掉内存里的占位、计数与内容。
    fn forget_requests(&self, request_ids: &[String]) {
        let mut rt = self.lock_rt();
        for id in request_ids {
            rt.in_flight_requests.remove(id);
            rt.request_attempts.remove(id);
            rt.resolve_attempts.remove(id);
            rt.request_meta.remove(id);
        }
    }

    /// 任务结束：它的会话、等待中的分派者回音、排定的自动重试、重启后重新执行的标记都不再
    /// 归指挥台管。
    pub(super) fn forget_task(&self, task_id: &str, step_ids: &[String], request_ids: &[String]) {
        {
            let mut rt = self.lock_rt();
            let keys: Vec<String> = rt
                .sessions
                .iter()
                .filter(|(_, t)| t.task_id == task_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                rt.sessions.remove(key);
            }
            let alive: Vec<String> = rt.sessions.keys().cloned().collect();
            rt.aliases.retain(|_, target| alive.contains(target));
            rt.pending_dispatch.remove(task_id);
            for step_id in step_ids {
                rt.retrying.remove(step_id);
                rt.restart_retries.remove(step_id);
            }
        }
        // 人在分派者会话里说话的那一轮还攥着发言权（`begin_lead_turn`）：它的归还只靠引擎看见
        // 「分派者这一轮结束了」，可上面已经把这条会话从引擎的视野里撤掉——不在这里还，之后这个
        // 任务里再发话、安排下一批都在等一块永远拿不到的牌子（收口批评审 R-A P1-2）。
        self.release_lead_turn(task_id);
        self.forget_requests(request_ids);
    }
}
