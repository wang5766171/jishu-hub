//! 步骤这一域的命令：改某一步的执行者、打断、推进、重试、跳过、答执行者的请求、任务的产物（逐个步骤会话的工具调用），
//! 以及人在界面上直接调整方案（v0.10.2 需求15，02 第 2 / 4 / 5 条：追加、插入、编辑、挪动、删除、暂缓、取消暂缓）。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use std::sync::Arc;

use tauri::AppHandle;

use super::candidates::{
    candidates, ensure_builtin_executor, ensure_step_model_in_candidates, ensure_task_agent,
    CommandCenterAgent,
};
use super::tasks::AnswerDto;
use super::{blocking, registry_of, service, CommandCenterState};
use crate::command_center::artifacts::collect_step_calls;
use crate::command_center::{
    ModelRef, MoveDirection, NewStepContent, Step, StepEditPatch, StepToolCalls,
};

/// 这一步要换成哪个执行者（v0.10.1 需求4 S3）：不给 / 空白 = 改回任务的默认执行者；给了就按**此刻**的候选
/// 校验它可用于任务——只收可用的智能体，不能用的写明原因（[`ensure_task_agent`]，和建任务、
/// 换执行者重做同一个来源、同一个纯函数）。候选由调用方取好传进来（这条命令还要用它校验模型）。
fn switchable_agent(
    agents: &[CommandCenterAgent],
    agent_id: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(agent_id) = agent_id.map(str::trim).filter(|a| !a.is_empty()) else {
        return Ok(None);
    };
    ensure_task_agent(agents, agent_id)
        .map_err(|refusal| format!("{refusal}，不能选它执行这一步"))?;
    Ok(Some(agent_id.to_string()))
}

/// 这一步要选的模型（v0.10.2 需求15 第 8 条）：不给 / 只给一半 = 跟任务（清掉步骤自己记的）；
/// 给了就过两条守卫——`executor`（这一步换完执行者之后的那个智能体号）必须是内置智能体
/// （[`ensure_builtin_executor`]），模型必须在它的候选里（[`ensure_step_model_in_candidates`]，
/// 候选和发起页的模型下拉同源：登记簿的 model store）。
async fn switchable_step_model(
    app: &AppHandle,
    agents: &[CommandCenterAgent],
    executor: &str,
    provider: Option<String>,
    model: Option<String>,
) -> Result<Option<ModelRef>, String> {
    let provider = provider
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let model = model
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let Some(provider) = provider else {
        return match model {
            // 两个都空 = 跟任务；只给一半不算数，说人话（和任务层追加 / 编辑同一句话）。
            None => Ok(None),
            Some(_) => Err("要给这一步选模型，服务商和模型都要选上".to_string()),
        };
    };
    let Some(model) = model else {
        return Err("要给这一步选模型，服务商和模型都要选上".to_string());
    };
    ensure_builtin_executor(agents, executor)?;
    let registry = registry_of(app)?;
    let wanted = executor.to_string();
    let options = blocking(move || {
        let agent = registry.require_agent(&wanted)?;
        let store = agent
            .as_model_store()
            .ok_or_else(|| format!("「{wanted}」不支持选模型"))?;
        store.picker_options()
    })
    .await?;
    ensure_step_model_in_candidates(&options, &provider, &model)?;
    Ok(Some(ModelRef { provider, model }))
}

/// 命令参数里是不是真给了模型（v0.10.2 需求15 第 8 条）：两个都空 / 全空白 = 没给（跟任务），
/// 不用为它去读任务行。
fn model_given(provider: &Option<String>, model: &Option<String>) -> bool {
    let has = |value: &Option<String>| value.as_deref().map_or(false, |v| !v.trim().is_empty());
    has(provider) || has(model)
}

/// 命令参数里的三态（v0.10.2 需求15，contract.md `command_center_update_step`）：「键没给」=
/// 这一项不改，「给了 null」= 清掉 / 改回默认，「给了值」= 换成它。Tauri 给命令参数走 `serde`
/// 时把前两种合成同一个 `None`（`CommandItem::deserialize_option` 两条路都走 `visit_none`），
/// `Option` 里套多少层都分不出；所以这里不实现 `Deserialize`，直接实现
/// [`tauri::ipc::CommandArg`] 看原始参数。空白字符串按「清掉」算——和换执行者
/// 「不给 / 空白 = 改回默认」一个口径。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Clearable {
    /// 键没给：这一项不改。
    Unset,
    /// 给了 null（或空白）：清掉 / 改回默认。
    Clear,
    /// 给了值：换成它（去首尾空白）。
    Set(String),
}

impl Clearable {
    /// 原始参数值 → 三态：纯逻辑，好测（命令这一层只做转手）。
    fn from_value(value: Option<&serde_json::Value>) -> Result<Clearable, String> {
        Ok(match value {
            None => Clearable::Unset,
            Some(serde_json::Value::Null) => Clearable::Clear,
            Some(serde_json::Value::String(value)) => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    Clearable::Clear
                } else {
                    Clearable::Set(trimmed.to_string())
                }
            }
            Some(_) => return Err("这一项只能给字符串或 null".to_string()),
        })
    }
}

impl<'de, R: tauri::Runtime> tauri::ipc::CommandArg<'de, R> for Clearable {
    fn from_command(
        command: tauri::ipc::CommandItem<'de, R>,
    ) -> Result<Self, tauri::ipc::InvokeError> {
        let value = match command.message.payload() {
            tauri::ipc::InvokeBody::Json(args) => args.get(command.key),
            tauri::ipc::InvokeBody::Raw(_) => {
                return Err(tauri::ipc::InvokeError::from(
                    "这条命令不支持原始字节参数".to_string(),
                ));
            }
        };
        Self::from_value(value).map_err(tauri::ipc::InvokeError::from)
    }
}

/// 三态还原成任务层 [`StepEditPatch`] 里对应的 `Option<Option<String>>`：
/// 键没给 = `None`（不改）；给了 null = `Some(None)`（清掉）；给了值 = `Some(Some(值))`。
fn as_patch_field(field: Clearable) -> Option<Option<String>> {
    match field {
        Clearable::Unset => None,
        Clearable::Clear => Some(None),
        Clearable::Set(value) => Some(Some(value)),
    }
}

/// 在最后追加一步（v0.10.2 需求15，02 第 2 条）。校验、事务、修订、时间线都在任务层
/// （`command_center/step_edits.rs`）；这里校验执行者的可用性，带了模型时走第 8 条的守卫
/// （这一步换完执行者是谁：不给执行者 = 任务的默认那一个）。`after_step_ids` 不给 =
/// 接在最后（依赖当前所有「后面没有别的步骤依赖它」的步骤）。`session` 是沿用谁的会话
/// （v0.10.3 需求10）：被沿用那一步的步骤 id 或显示序号，不给 = 新会话。
#[tauri::command]
pub(crate) async fn command_center_append_step(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    title: String,
    instruction: String,
    project: String,
    agent_id: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    session: Option<String>,
    after_step_ids: Option<Vec<String>>,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let (_projects, agents) = candidates(&app).await?;
    let agent_id = switchable_agent(&agents, agent_id.as_deref())?;
    let (provider, model) = if model_given(&provider, &model) {
        let task = blocking({
            let service = Arc::clone(&service);
            let task_id = task_id.clone();
            move || service.task_of(&task_id)
        })
        .await?;
        let executor = agent_id
            .clone()
            .or_else(|| task.executor_agent_id.clone())
            .unwrap_or_default();
        let model = switchable_step_model(&app, &agents, &executor, provider, model).await?;
        (
            model.as_ref().map(|m| m.provider.clone()),
            model.map(|m| m.model),
        )
    } else {
        (None, None)
    };
    let content = NewStepContent {
        title,
        instruction,
        project,
        agent_id,
        provider,
        model,
        session_from: session,
    };
    service
        .append_step(&task_id, &content, after_step_ids)
        .await
}

/// 在某一步后面插入一步（02 第 4 条的「在后面插入」）：只依赖那一步，和别的下游并行。
#[tauri::command]
pub(crate) async fn command_center_insert_step(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    after_step_id: String,
    title: String,
    instruction: String,
    project: String,
    agent_id: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    session: Option<String>,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let (_projects, agents) = candidates(&app).await?;
    let agent_id = switchable_agent(&agents, agent_id.as_deref())?;
    let (provider, model) = if model_given(&provider, &model) {
        let task = blocking({
            let service = Arc::clone(&service);
            let task_id = task_id.clone();
            move || service.task_of(&task_id)
        })
        .await?;
        let executor = agent_id
            .clone()
            .or_else(|| task.executor_agent_id.clone())
            .unwrap_or_default();
        let model = switchable_step_model(&app, &agents, &executor, provider, model).await?;
        (
            model.as_ref().map(|m| m.provider.clone()),
            model.map(|m| m.model),
        )
    } else {
        (None, None)
    };
    let content = NewStepContent {
        title,
        instruction,
        project,
        agent_id,
        provider,
        model,
        session_from: session,
    };
    service
        .insert_step(&task_id, &after_step_id, &content)
        .await
}

/// 编辑一步（02 第 4 条）：没给的字段不改；执行者给 null = 改回任务的默认执行者，
/// 服务商 / 模型给 null = 清掉；会话（v0.10.3 需求10）给 null / 空白 = 改回新会话，给了值 = 沿用那一步
/// （步骤 id 或显示序号）。只对「分步指定」的任务能按步骤选执行者；给了模型时走第 8 条
/// 的守卫（这一步换完执行者是谁：执行者没动就是它现在那一个，清掉执行者 = 任务默认）。
#[tauri::command]
pub(crate) async fn command_center_update_step(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    title: Option<String>,
    instruction: Option<String>,
    project: Option<String>,
    agent_id: Clearable,
    provider: Clearable,
    model: Clearable,
    depends_on: Option<Vec<String>>,
    session: Clearable,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let (_projects, agents) = candidates(&app).await?;
    let mut agent_id = as_patch_field(agent_id);
    if let Some(Some(agent)) = agent_id.clone() {
        agent_id = Some(switchable_agent(&agents, Some(&agent))?);
    }
    // 三态（contract.md `command_center_update_step`）：两个都空着没给 = 不改；都给 null / 空白
    // = 清掉（跟任务）；给了值 = 过第 8 条的守卫。只给一半（值 / null 混着）都拦下。
    let (patch_provider, patch_model) = match (provider, model) {
        (Clearable::Unset, Clearable::Unset) => (None, None),
        (Clearable::Set(provider), Clearable::Set(model)) => {
            let (step, task) = blocking({
                let service = Arc::clone(&service);
                let step_id = step_id.clone();
                move || service.step_with_task(&step_id)
            })
            .await?;
            // 编辑完这一步由谁执行：执行者给了值用那个；清掉 = 任务默认；没给 = 它现在那一个。
            let executor = match agent_id.as_ref() {
                Some(Some(agent)) => agent.clone(),
                Some(None) => task.executor_agent_id.clone().unwrap_or_default(),
                None => step
                    .agent_id
                    .clone()
                    .or_else(|| task.executor_agent_id.clone())
                    .unwrap_or_default(),
            };
            let picked =
                switchable_step_model(&app, &agents, &executor, Some(provider), Some(model))
                    .await?
                    .expect("服务商和模型都给了值：守卫过了就是这一组");
            (Some(Some(picked.provider)), Some(Some(picked.model)))
        }
        (Clearable::Clear, Clearable::Clear) => (Some(None), Some(None)),
        _ => return Err("要给这一步选模型，服务商和模型都要选上；要清掉就都清掉".to_string()),
    };
    let patch = StepEditPatch {
        title,
        instruction,
        project,
        agent_id,
        provider: patch_provider,
        model: patch_model,
        depends_on,
        session: as_patch_field(session),
    };
    service.update_step(&step_id, patch).await
}

/// 从这一步克隆出一步（v0.10.3 需求10，确认49 / 验收 10）：新步骤带着项目、执行者、工作树、会话，
/// 标题加「（续）」，指令空着等写。校验与落库在任务层（`step_edits.rs::clone_step`）。
#[tauri::command]
pub(crate) async fn command_center_clone_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<Step, String> {
    let service = service(&cc)?;
    service.clone_step(&step_id).await
}

/// 挪动一步（02 第 4 条）：`up` / `down` 在同一次序里挪一格，`to` 挪到 `target_step_id`
/// 那一步的后面（可以跨批次）。只动编号，不动依赖。
#[tauri::command]
pub(crate) async fn command_center_move_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    direction: String,
    target_step_id: Option<String>,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let direction = MoveDirection::parse(&direction, target_step_id.as_deref())?;
    service.move_step(&step_id, direction).await
}

/// 删掉一步（02 第 4 条）：原来依赖它的步骤改成依赖「它自己的依赖」。
#[tauri::command]
pub(crate) async fn command_center_remove_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.remove_step(&step_id).await.map(|_| ())
}

/// 暂缓一步（02 第 5 条）：排队中 / 就绪的先放一放，轮到它也不开跑，依赖它的照常等。
#[tauri::command]
pub(crate) async fn command_center_hold_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<Step, String> {
    let service = service(&cc)?;
    service.hold_step(&step_id).await
}

/// 取消暂缓（02 第 5 条）：回到排队中，依赖满足的话巡检照常开跑。
#[tauri::command]
pub(crate) async fn command_center_release_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<Step, String> {
    let service = service(&cc)?;
    service.release_step(&step_id).await
}

/// 改某一步的执行者，顺带这一步自己的模型（v0.10.1 需求4「按步骤指定执行智能体」S3；
/// v0.10.2 需求15 第 8 条加 `provider` / `model`）。只对还没开始的步骤生效（服务层守卫）；
/// 执行者按此刻的候选校验，模型走第 8 条的守卫（这一步换完执行者是谁：不给执行者 = 任务的
/// 默认那一个）。`agent_id` 不给 / 空白 = 改回任务的默认执行者；`provider` / `model` 不给 =
/// 跟任务（清掉步骤自己记的）——选择器存的是全量状态，「跟任务（…）」那一项就是不给。
/// v0.10.3 需求1 起「执行者方式」退休，统一任务与分步指定同一条路（走查 B2：修复前这里
/// 还有个按方式分支丢统一任务模型的口子）。返回改完的步骤。
#[tauri::command]
pub(crate) async fn command_center_set_step_agent(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    agent_id: Option<String>,
    provider: Option<String>,
    model: Option<String>,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let (_projects, agents) = candidates(&app).await?;
    let agent_id = switchable_agent(&agents, agent_id.as_deref())?;
    // 模型的守卫要看这一步换完执行者是谁：不给执行者 = 任务的默认那一个。
    let (_step, task) = blocking({
        let service = Arc::clone(&service);
        let step_id = step_id.clone();
        move || service.step_with_task(&step_id)
    })
    .await?;
    let executor = agent_id
        .clone()
        .or_else(|| task.executor_agent_id.clone())
        .unwrap_or_default();
    let model = if model_given(&provider, &model) {
        switchable_step_model(&app, &agents, &executor, provider, model).await?
    } else {
        None
    };
    service
        .set_step_agent(&step_id, agent_id.as_deref(), model.as_ref())
        .await
}

/// 任务的产物查询（v0.10.0 公司实测反馈轮第 13 条）：逐个读这个任务里有会话号的步骤的
/// 会话，回每个会话的工具调用（名字 + 入参里的字符串项）。「哪些算产物」在界面按会话页
/// 产物中心那一份规则算，这里不判。
#[tauri::command]
pub(crate) async fn command_center_artifacts(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Vec<StepToolCalls>, String> {
    let service = service(&cc)?;
    let registry = registry_of(&app)?;
    let detail = blocking({
        let service = Arc::clone(&service);
        move || service.get_task(&task_id)
    })
    .await?;
    blocking(move || {
        Ok(collect_step_calls(
            &detail.task,
            &detail.steps,
            |agent_id, encoded, session_id| {
                registry
                    .require_agent(agent_id)?
                    .get_session_messages(session_id, encoded)
            },
        ))
    })
    .await
}

#[tauri::command]
pub(crate) async fn command_center_interrupt_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.interrupt_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_advance_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    message: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    // 人在界面上点的「推进」（B2-R3）：执行者收到的第一行写「用户」。
    service
        .advance_step(
            &step_id,
            &message,
            crate::command_center::prompts::FollowUpSource::User,
        )
        .await
        .map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_retry_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.retry_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_skip_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.skip_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_answer_request(
    cc: tauri::State<'_, CommandCenterState>,
    request_id: String,
    answer: AnswerDto,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.answer_request(&request_id, answer.into()).await
}

/// 三态的判定钉在这份里：命令那一层（Tauri 的参数提取）只做转手。键没给由
/// `Clearable::from_command` 走到 `Unset`；这里直接测值这半边。
#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::{as_patch_field, Clearable};

    /// 走查 B2（P1）：换执行者的模型守卫不再按执行者方式分支——需求1 起「统一执行」的
    /// 任务一样能换执行者、一样能选模型，修复前 `executor_mode != PerStep` 的分支把
    /// 统一任务的模型静默丢掉（步骤卡选了模型点下去什么也不发生，和需求3 批次02 的
    /// 「写了模型静默丢」同类病）。命令要 Tauri 应用才起得来，照 `sessions.rs` 删会话
    /// 那条的写法读源码钉住：命令体里没有方式分支，给了模型统一走候选守卫。
    #[test]
    fn set_step_agent_carries_the_model_for_unified_tasks_too() {
        let src = include_str!("steps.rs");
        let signature = ["pub(crate) async fn command_center_", "set_step_agent("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("command_center_set_step_agent 必须能找到");
        let normalized = head.replace("\r\n", "\n");
        let body = normalized.split("\n}\n").next().expect("找到命令体");
        assert!(
            !body.contains("executor_mode"),
            "换执行者不再看执行者方式（B2）：统一任务一样走模型守卫：{body}"
        );
        assert!(
            body.contains("switchable_step_model"),
            "给了模型统一走候选守卫（v0.10.2 需求15 第 8 条）：{body}"
        );
    }

    #[test]
    fn clearable_splits_null_and_missing_from_a_value() {
        // 键没给 = 不改。
        assert_eq!(Clearable::from_value(None).unwrap(), Clearable::Unset);
        // 给了 null = 清掉，不再是「不改」。
        assert_eq!(
            Clearable::from_value(Some(&Value::Null)).unwrap(),
            Clearable::Clear
        );
        // 给了值：去掉空白后落「换成它」。
        assert_eq!(
            Clearable::from_value(Some(&Value::String(" other-agent ".into()))).unwrap(),
            Clearable::Set("other-agent".into())
        );
        // 空白字符串按「清掉」算（和换执行者「不给 / 空白 = 改回默认」一个口径）。
        assert_eq!(
            Clearable::from_value(Some(&Value::String("  ".into()))).unwrap(),
            Clearable::Clear
        );
        // 别的形状说人话。
        assert!(Clearable::from_value(Some(&Value::from(3u32))).is_err());
        // 还原成任务层的补丁字段。
        assert_eq!(as_patch_field(Clearable::Unset), None, "键没给 = 不改");
        assert_eq!(
            as_patch_field(Clearable::Clear),
            Some(None),
            "给了 null = 清掉"
        );
        assert_eq!(
            as_patch_field(Clearable::Set("other-agent".into())),
            Some(Some("other-agent".into()))
        );
    }
}
