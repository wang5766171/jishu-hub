//! 任务这一域的命令：建任务（新建任务表单 / 在会话里一句话发起，入参按建任务那一刻的候选校验）、列表与详情、
//! 重新分派、「没拿到方案」之后重试、取消、开始执行、删除、需要你处理的任务和条数。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use serde::Deserialize;
use tauri::AppHandle;

use super::candidates::{candidates, UNUSABLE_NOT_INSTALLED};
use super::{blocking, service, CommandCenterState};
use crate::command_center::{
    AnswerValue, CreateTaskRequest, ExecutionSettingsView, ExecutorMode, KnownProject,
    PlanRevisionSummary, PlanSnapshotStep, Task, TaskDetail, TaskGroupInfo, TaskListItem, Tier,
};

/// 用户在处理面板里对「执行者询问」的答复（命令入参形状，见前端 `AnswerValue`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum AnswerDto {
    Approve,
    Deny,
    Option { value: String },
    Text { value: String },
}

impl From<AnswerDto> for AnswerValue {
    fn from(answer: AnswerDto) -> AnswerValue {
        match answer {
            AnswerDto::Approve => AnswerValue::Approve,
            AnswerDto::Deny => AnswerValue::Deny,
            AnswerDto::Option { value } => AnswerValue::Option(value),
            AnswerDto::Text { value } => AnswerValue::Text(value),
        }
    }
}

/// 新建任务的入参，按建任务那一刻的候选校验一遍、拼成引擎的请求。表单新建和「在会话里直接发起」共用
///（后者是 v0.10.0 需求2 装包后第七轮反馈第 1 条，用户裁决：「是取默认值」）。
#[allow(clippy::too_many_arguments)]
async fn build_create_request(
    app: &AppHandle,
    cc: &CommandCenterState,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    executor_provider: Option<String>,
    executor_model: Option<String>,
    auto_run: Option<bool>,
    // 执行者方式（v0.10.1 需求4）：`unified`（统一，缺省）/ `per_step`（分步指定）。不传 = 统一。
    executor_mode: Option<String>,
    // Worktree 模式（v0.10.2 需求16）：任务级，建任务时定。不传 = 关。
    worktree_mode: Option<bool>,
) -> Result<CreateTaskRequest, String> {
    let service = service(cc)?;
    let tier = Tier::parse(tier.trim()).ok_or_else(|| "审批档无法识别，请重新选择".to_string())?;
    let executor_mode = match executor_mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        None => ExecutorMode::Unified,
        Some(raw) => ExecutorMode::parse(raw).ok_or_else(|| {
            "执行者方式无法识别，请重新选择（统一执行者 / 分步指定执行者）".to_string()
        })?,
    };
    // 候选现取：建任务那一刻可用什么，就按什么校验分派者的方案。
    let (projects, agents) = candidates(app).await?;
    if projects.is_empty() {
        return Err("没有可用的项目：请先在项目列表里添加一个项目".to_string());
    }
    // 关键数据（v0.10.3 需求4）：快照里的候选有多少是测试留下的——材料侧（可用项目、范围搜索）
    // 会按这个标记滤掉它们；有残留才打，免得刷屏。
    let leftover_count = projects
        .iter()
        .filter(|project| project.test_leftover)
        .count();
    if leftover_count > 0 {
        log::info!(
            "[command-center] 建任务：{} 个候选、{} 个测试残留",
            projects.len(),
            leftover_count
        );
    }
    cc.memo.set_projects(
        projects
            .iter()
            .map(|project| project.path.clone())
            .collect(),
    );
    // 能给任务用的智能体（S6：不能用的也列在候选里，只是带着原因；这里只要能用的）。
    let known_agents: Vec<String> = agents
        .iter()
        .filter(|agent| agent.usable)
        .map(|agent| agent.id.clone())
        .collect();
    for (role, agent_id) in [
        ("分派者", dispatcher_agent_id.trim()),
        (
            "执行者",
            executor_agent_id.as_deref().unwrap_or_default().trim(),
        ),
    ] {
        if agent_id.is_empty() {
            continue;
        }
        match agents.iter().find(|agent| agent.id == agent_id) {
            Some(agent) if agent.usable => {}
            Some(agent) => {
                let why = match agent.unusable_reason.as_deref() {
                    Some(UNUSABLE_NOT_INSTALLED) => "还没有安装",
                    _ => "它的事件不经过指挥台，任务没法知道它哪一步做完了",
                };
                return Err(format!(
                    "{role}用的这个智能体现在不能用于任务（{why}），请换一个"
                ));
            }
            None => {
                return Err(format!(
                    "{role}用的这个智能体现在不能用于任务（不在可用列表里），请换一个"
                ));
            }
        }
    }
    Ok(CreateTaskRequest {
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        executor_mode,
        // 分步指定的任务不接受「直接开始执行」（建任务时拦下，见 `CreateTaskRequest::validate`）。
        auto_run: auto_run.unwrap_or_else(|| service.settings().auto_run_default),
        worktree_mode: worktree_mode.unwrap_or(false),
        known_projects: projects
            .into_iter()
            .map(|project| KnownProject {
                path: project.path,
                name: project.name,
            })
            .collect(),
        known_agents,
    })
}

#[tauri::command]
pub(crate) async fn command_center_create_task(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    // 定格的执行模型（v0.10.0 公司实测反馈轮第 3 / 4 条）。不传 = 跟随全局激活模型。
    executor_provider: Option<String>,
    executor_model: Option<String>,
    // 方案出来直接开始执行（v0.10.0 公司实测反馈轮第 1 条）。不传 = 按指挥台设置里的默认值
    // （插件中心「任务指挥台」卡，一页纸批注第 5 条「是否默认直接执行」）。
    auto_run: Option<bool>,
    // 执行者方式（v0.10.1 需求4）：`unified`（统一，缺省）/ `per_step`（分步指定）。
    executor_mode: Option<String>,
    // Worktree 模式（v0.10.2 需求16）：任务级，建任务时定。不传 = 关。
    worktree_mode: Option<bool>,
    // 第一句话（v0.10.1「出方案改成一段」第三段 2，可选）：给了且非空 → 和「在会话里发起」同一条路，
    // 任务以「还没有方案」建好、这句话原样发给主智能体（前端按界面语言把用户的意图整理好传过来）；
    // 不给 → 看板老路（直接出考卷），一个字不变。
    first_message: Option<String>,
) -> Result<Task, String> {
    let service = service(&cc)?;
    let request = build_create_request(
        &app,
        &cc,
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        auto_run,
        executor_mode,
        worktree_mode,
    )
    .await?;
    service
        .create_task_with_first_message(request, first_message.as_deref())
        .await
}

/// 在会话里直接发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：「可以通过会话直接发起任务」）。
/// 入参和新建任务表单一样（界面按表单的默认值给），goal 是任务目标。`first_message` 是原样发给主智能体的
/// 第一句话——发起页是常规会话页的输入框（第八轮反馈第 3 条），那句话里可能带附件说明、点名的技能，
/// 和目标可以不是同一句；不给时就是目标。主智能体定的验收标准随方案动作块交回、接着出方案；事项明确的任务
/// 不问（第八轮反馈第 2 条，用户：「不要引导智能体去进行询问，事项比较明确的任务，直接规划就行」）。
/// `pending_key`（v0.10.2 需求2 第 3 件）：前端发起那一次按普通发送起的直播的编号（`pending-` 开头），
/// 主智能体这一轮用它——前端起的那条直播才接得上事件；不给就由后台自己造。
#[tauri::command]
pub(crate) async fn command_center_start_task_from_conversation(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    executor_provider: Option<String>,
    executor_model: Option<String>,
    auto_run: Option<bool>,
    executor_mode: Option<String>,
    worktree_mode: Option<bool>,
    first_message: Option<String>,
    pending_key: Option<String>,
) -> Result<Task, String> {
    let service = service(&cc)?;
    let request = build_create_request(
        &app,
        &cc,
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        auto_run,
        executor_mode,
        worktree_mode,
    )
    .await?;
    // 第一句话：给了、且不是空白就用它；否则就是目标（规则和用例在 `command_center::lead_first_message`）。
    let first = crate::command_center::lead_first_message(&request.goal, first_message.as_deref());
    // 编号只认临时键的写法：拿着别的值当会话号往下传，会被当成续一个不存在的会话。
    let key = pending_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty());
    if let Some(k) = key {
        if !crate::agent::command_config::is_transient_session_id(k) {
            return Err("直播编号无法识别".to_string());
        }
    }
    service
        .start_task_from_conversation(request, &first, key)
        .await
}

/// 「没拿到方案」之后重试（v0.10.1 需求4 L3 / L4）：还没有方案的任务重新请分派者出方案，任务转回「分派中」。
/// 注意：等到分派者把方案出完才返回（可能要几分钟）；期间的进展经 `command-center-event` 推给界面。
#[tauri::command]
pub(crate) async fn command_center_retry_plan(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Task, String> {
    let service = service(&cc)?;
    service.retry_plan(&task_id).await
}

#[tauri::command]
pub(crate) async fn command_center_list_tasks(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<TaskListItem>, String> {
    let service = service(&cc)?;
    blocking(move || service.task_list_items()).await
}

#[tauri::command]
pub(crate) async fn command_center_get_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<TaskDetail, String> {
    let service = service(&cc)?;
    blocking(move || service.get_task(&task_id)).await
}

/// 注意：等到分派者把方案改完才返回（可能要几分钟）；期间的进展经
/// `command-center-event` 推给界面。
#[tauri::command]
pub(crate) async fn command_center_replan_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    instruction: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service
        .replan_task(&task_id, &instruction)
        .await
        .map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_cancel_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.cancel_task(&task_id).await
}

/// 开始执行一个停在「方案待确认」的任务（R1）。任务不在等确认时报带
/// `TASK_NOT_CONFIRMABLE:` 前缀的错误；成功返回任务的最新样子。
#[tauri::command]
pub(crate) async fn command_center_start_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Task, String> {
    let service = service(&cc)?;
    service.start_task(&task_id).await
}

/// 删除一个已经结束（已完成 / 已取消）的任务，连同它的步骤、时间线、请求和
/// 分派者对话（S7）。没结束的报带 `TASK_NOT_FINISHED:` 前缀的错误。
#[tauri::command]
pub(crate) async fn command_center_delete_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    blocking(move || service.delete_task(&task_id)).await
}

/// 归档 / 取消归档一批任务（v0.10.1 需求11）。归档只是清单上的一个标记：不影响任务自己的运行，没结束的
/// 也能归档。单个右键和批量共用它（单个就是一批里只有一条）。返回这次改动了几个（已经是要的样子的不算）。
/// 改完发一次「有变化，重读」：「需要你处理」的数字跟着变，托盘提示也跟着刷新。
#[tauri::command]
pub(crate) async fn archive_set_tasks(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_ids: Vec<String>,
    archived: bool,
) -> Result<usize, String> {
    let service = service(&cc)?;
    let changed = blocking(move || service.set_tasks_archived(task_ids, archived)).await?;
    if changed > 0 {
        super::notify_all_changed(&app);
    }
    Ok(changed)
}

/// 改任务的名字（v0.10.3 需求20）：右键「重命名」的后端。只写名字这一列（`title`，见
/// `Store::set_task_title`），不被任务状态变化时的整行覆盖冲回；改完发一次「有变化，重读」
/// （任务清单、托盘提示跟着刷新）。名字先在 service 层过口径（空白存不了、超 40 截断），
/// 返回改完的任务。
#[tauri::command]
pub(crate) async fn command_center_rename_task(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    title: String,
) -> Result<Task, String> {
    let service = service(&cc)?;
    let task = service.rename_task(&task_id, &title).await?;
    super::notify_all_changed(&app);
    Ok(task)
}

/// 全部分组，按建的先后排（v0.10.3 需求19）：任务列表最上面的分组节、右键「加入分组」子菜单
/// 都按这一份画。读不出当空（和清单读不出同理，别拖垮页面）。
#[tauri::command]
pub(crate) async fn command_center_list_groups(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<TaskGroupInfo>, String> {
    let service = service(&cc)?;
    blocking(move || service.task_groups()).await
}

/// 建一个分组（v0.10.3 需求19，右键「加入分组」→「新建分组…」的后端）。名字先在 service 层过口径
/// （空白存不了、超 40 截断）；建满 5 个再建报带 `GROUP_LIMIT:` 前缀的错，界面把「新建分组…」灰掉
/// 写着原因。改完发一次「有变化，重读」（列表最上面的分组节跟着刷新）。
#[tauri::command]
pub(crate) async fn command_center_create_group(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    name: String,
) -> Result<TaskGroupInfo, String> {
    let service = service(&cc)?;
    let group = service.create_task_group(&name).await?;
    super::notify_all_changed(&app);
    Ok(group)
}

/// 改分组名（v0.10.3 需求19，分组标题条右键「重命名分组」的后端）。改完发一次「有变化，重读」。
#[tauri::command]
pub(crate) async fn command_center_rename_group(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    group_id: String,
    name: String,
) -> Result<TaskGroupInfo, String> {
    let service = service(&cc)?;
    let group = service.rename_task_group(&group_id, &name).await?;
    super::notify_all_changed(&app);
    Ok(group)
}

/// 删除分组（v0.10.3 需求19，分组标题条右键「删除分组」的后端）：**不删任务**——里面任务的分组列
/// 清空，任务回到普通列表。改完发一次「有变化，重读」。
#[tauri::command]
pub(crate) async fn command_center_delete_group(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    group_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.delete_task_group(&group_id).await?;
    super::notify_all_changed(&app);
    Ok(())
}

/// 把任务放进 / 挪到 / 移出分组（v0.10.3 需求19，右键「加入分组」子菜单、「移出分组」的后端）。
/// `group_id` 不给 = 移出分组。一个任务只在一个分组里：挪就是改这一列。改完发一次
/// 「有变化，重读」（任务挪进哪个分组节、角标数字跟着变）。
#[tauri::command]
pub(crate) async fn command_center_set_task_group(
    app: tauri::AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    group_id: Option<String>,
) -> Result<(), String> {
    let service = service(&cc)?;
    service
        .set_task_group(&task_id, group_id.as_deref())
        .await?;
    super::notify_all_changed(&app);
    Ok(())
}

/// 「需要你处理」的任务 id，最近有动静的在前（角标点进来跳到第一个）。
#[tauri::command]
pub(crate) async fn command_center_attention_tasks(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<String>, String> {
    let service = service(&cc)?;
    blocking(move || service.attention_tasks()).await
}

/// 档案被谁占着（v0.10.2 需求16 第一步）：另一个活实例（心跳没过期）正用着这份档案库时，
/// 返回它的实例号，指挥台顶部拿它提示「另一个机枢进程在跑，这里不自动推进」；没被占 → `None`。
#[tauri::command]
pub(crate) async fn command_center_archive_held(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Option<String>, String> {
    let service = service(&cc)?;
    Ok(service.archive_held_by())
}

#[tauri::command]
pub(crate) async fn command_center_attention_count(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<usize, String> {
    let service = service(&cc)?;
    blocking(move || service.attention_count()).await
}

/// 一个任务的历次方案修订（摘要，旧前新后；v0.10.2 需求15，02 第 7 条）：卡片上的
/// 「调整记录」折叠区用。任务不在了报一句给人看的原因。
#[tauri::command]
pub(crate) async fn command_center_plan_revisions(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Vec<PlanRevisionSummary>, String> {
    let service = service(&cc)?;
    blocking(move || service.plan_revisions(&task_id)).await
}

/// 某一版的完整方案（只读）：`PlanSnapshotStep[]`（camelCase，前后端约定见 contract.md）。
/// 没有这一版（或还没有方案）报一句给人看的原因。
#[tauri::command]
pub(crate) async fn command_center_plan_revision_plan(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    revision: u32,
) -> Result<Vec<PlanSnapshotStep>, String> {
    let service = service(&cc)?;
    blocking(move || service.plan_revision_plan(&task_id, revision)).await
}

/// 只读的「执行设置」面板（v0.10.2 需求15，02 第 9 条；contract.md 的「补充」）：
/// `started` 是点「开始执行」那一刻的快照（升级前就开始的任务、或还没点过 → null），
/// `current` 是任务行上的现值。要改审批档还在看板改（现状）。
#[tauri::command]
pub(crate) async fn command_center_execution_settings(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<ExecutionSettingsView, String> {
    let service = service(&cc)?;
    blocking(move || service.execution_settings(&task_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 入参形状锚定：前端 `AnswerValue` 的四种写法都能收下。
    #[test]
    fn answer_dto_matches_the_frontend_shapes() {
        let parse = |json: &str| serde_json::from_str::<AnswerDto>(json);
        assert_eq!(parse(r#"{"kind": "approve"}"#).unwrap(), AnswerDto::Approve);
        assert_eq!(parse(r#"{"kind": "deny"}"#).unwrap(), AnswerDto::Deny);
        assert_eq!(
            parse(r#"{"kind": "option", "value": "a"}"#).unwrap(),
            AnswerDto::Option { value: "a".into() }
        );
        assert_eq!(
            parse(r#"{"kind": "text", "value": "就这样"}"#).unwrap(),
            AnswerDto::Text {
                value: "就这样".into()
            }
        );
        // 写错的种类 / 内部代号（PascalCase）一律不收。
        assert!(parse(r#"{"kind": "Option", "value": "a"}"#).is_err());
        assert!(parse(r#"{"kind": "maybe"}"#).is_err());
        assert_eq!(
            AnswerValue::from(AnswerDto::Option { value: "a".into() }),
            AnswerValue::Option("a".into())
        );
    }

    /// 任务列表项是摊平的：任务字段与四个计数在同一层（前端 `TaskListItem`
    /// 直接继承任务字段）。
    #[test]
    fn task_list_item_is_flat_on_the_wire() {
        let item = TaskListItem::new(
            Task {
                id: "t1".into(),
                title: "标题".into(),
                goal: "目标".into(),
                acceptance: None,
                project_scope: vec![],
                tier: Tier::FullAuto,
                status: crate::command_center::TaskStatus::Active,
                dispatcher_agent_id: "d".into(),
                dispatcher_provider: None,
                dispatcher_model: None,
                dispatcher_session_id: None,
                executor_agent_id: Some("e".into()),
                executor_provider: None,
                executor_model: None,
                executor_mode: ExecutorMode::Unified,
                plan_summary: None,
                auto_run: false,
                worktree_mode: false,
                plan_confirmed: true,
                plan_revision: 0,
                last_plan_issue: None,
                integration_branch: None,
                created_at: 1,
                updated_at: 2,
                finished_at: None,
            },
            crate::command_center::TaskSummaryCounters {
                total_steps: 3,
                completed_steps: 1,
                running_steps: 1,
                attention_steps: 0,
            },
            vec!["D:/work/alpha".into(), "D:/work/beta".into()],
            2,
        );
        let json = serde_json::to_value(&item).unwrap();
        let flat = json.as_object().expect("对象");
        assert_eq!(flat.get("id").and_then(|v| v.as_str()), Some("t1"));
        assert_eq!(flat.get("status").and_then(|v| v.as_str()), Some("active"));
        assert_eq!(flat.get("total_steps").and_then(|v| v.as_u64()), Some(3));
        assert_eq!(
            flat.get("completed_steps").and_then(|v| v.as_u64()),
            Some(1)
        );
        assert!(flat.get("task").is_none() && flat.get("counters").is_none());
        // 任务的 24 个字段（v0.10.1 需求4 起「执行者方式」、v0.10.2 需求15 起「当前是第几版方案」、
        // 批次02 起「上次的调整没有成功」、需求16 起「Worktree 模式 + 集成分支」）
        // + 4 个计数 + 项目路径 + 批次数（任务批次）+ 归档了没有（v0.10.1 需求11）
        // + 在哪个自己建的分组里（v0.10.3 需求19）。
        assert_eq!(flat.len(), 32);
        assert_eq!(flat.get("archived").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(flat.get("group_id"), Some(&serde_json::Value::Null));
        assert_eq!(flat.get("auto_run").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(
            flat.get("executor_mode").and_then(|v| v.as_str()),
            Some("unified")
        );
        assert_eq!(flat.get("batch_count").and_then(|v| v.as_u64()), Some(2));
        assert_eq!(
            flat.get("project_paths"),
            Some(&serde_json::json!(["D:/work/alpha", "D:/work/beta"]))
        );
    }
}
