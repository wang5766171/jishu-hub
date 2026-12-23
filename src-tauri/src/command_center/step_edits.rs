//! 人在界面上直接调整方案（v0.10.2 需求15，02 第 2 / 4 条）：追加 / 插入 / 编辑 / 挪动 / 删除，
//! 以及「已暂缓」那一对（hold / release）。
//!
//! 每个操作都是 [`Store`] 上一个 `BEGIN IMMEDIATE` 事务：读此刻的任务与步骤 → 守卫（任务能调、
//! 步骤没开跑）→ 校验（依赖存在且不成环、项目目录存在——与整份方案校验共用 [`checked_deps`]）→
//! 原地写这一行（id 不变；没改动的行不动，只是编号变了的行只改 `position` 那一列）→ 重排编号 →
//! 记一版方案修订（`actor` 记 user）→ 写时间线；服务层成功后立刻巡检一次。要不要回
//! 「方案待确认」看审批档（02 第 4 节的规则表，[`confirm::confirm_after_adjustment`]）。
//!
//! 暂缓 / 取消暂缓不动方案：步骤状态 `paused` ↔ `queued`，只记时间线、不记修订。巡检对
//! `paused` 的步骤不开跑（`engine::plan_tick` 的三段都只看执行中 / 排队中 / 就绪），依赖它的
//! 步骤照常等（`paused` 不是死路，`StepStatus::is_dead_end` 不认它）。

use std::sync::Arc;

use rusqlite::{params, Connection};

use super::confirm;
use super::model::*;
use super::plan_build::{apply_inherited_session, plan_worktree_columns, renumber_as_listed};
use super::plan_revisions::{
    insert_plan_revision, plan_snapshot_json, NewPlanRevision, ACTOR_USER,
};
use super::projects::existing_dir;
use super::reply_parse::{checked_deps, validate_session_source};
use super::service::CommandCenterService;
use super::store::{
    db_err, from_json, insert_event_row, insert_step_row, insert_stop_row, query_all, query_one,
    refresh_task_status, resolve_open_step_stops, row_step, row_task, set_plan_confirmed,
    update_step_row, Store, STEP_COLS, TASK_COLS,
};
use super::task_state::{immediate, update_task_row};

/// 人直接调整的修订来源（contract.md 的取值）。
pub(crate) const SOURCE_APPEND: &str = "append";
pub(crate) const SOURCE_INSERT: &str = "insert";
pub(crate) const SOURCE_EDIT: &str = "edit";
pub(crate) const SOURCE_MOVE: &str = "move";
pub(crate) const SOURCE_REMOVE: &str = "remove";
pub(crate) const SOURCE_CLONE: &str = "clone";

/// 一步的新内容（追加 / 插入用；02 第 2 / 4 条）。执行智能体可不可用由接入层在命令里校验
/// （`ensure_task_agent`，和换执行者同一个来源）；这里只管守卫与落库。
#[derive(Debug, Clone)]
pub struct NewStepContent {
    pub title: String,
    pub instruction: String,
    /// 项目目录：必须是本机真实存在的目录（任务限定了范围的还必须在范围内），落库存
    /// 登记簿口径的规范路径。
    pub project: String,
    /// `None` = 任务的默认执行者。
    pub agent_id: Option<String>,
    /// 这一步指定的模型（02 第 8 条）：`provider` / `model` 成对才作数，空 = 照任务规则。
    pub provider: Option<String>,
    pub model: Option<String>,
    /// 沿用谁的会话（v0.10.3 需求10）：被沿用那一步的步骤 id 或显示序号（字符串）；`None` / 空 =
    /// 新会话。校验与抩会话在 `append_step` / `insert_step` 里做（确认45 的条件）。
    pub session_from: Option<String>,
}

/// 对一步的部分改动（编辑用，contract.md 的约定）：`None` = 这一项不改；
/// `agent_id` / `provider` / `model` / `session` 里的 `Some(None)` = 改回默认执行者 / 清掉 / 改回新会话。
/// `session` 的 `Some(Some(引用))` = 沿用那一步的会话（步骤 id 或显示序号，v0.10.3 需求10）。
#[derive(Debug, Clone, Default)]
pub struct StepEditPatch {
    pub title: Option<String>,
    pub instruction: Option<String>,
    pub project: Option<String>,
    pub agent_id: Option<Option<String>>,
    pub provider: Option<Option<String>>,
    pub model: Option<Option<String>>,
    pub depends_on: Option<Vec<String>>,
    pub session: Option<Option<String>>,
}

/// 挪动的方向（contract.md：`up` / `down` / `to`）。`To` 是挪到某一步的后面（可以跨批次）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MoveDirection {
    /// 在同一次序里挪一格。
    Up,
    Down,
    /// 挪到 `To` 里那一步的后面。
    To(String),
}

impl MoveDirection {
    /// 命令层把前端给的 `direction` / `target_step_id` 交到这里解析；不认识的说人话。
    /// up / down 不带目标、to 必须带：组合错了不悄悄丢掉那半截，直接说。
    pub fn parse(direction: &str, target_step_id: Option<&str>) -> Result<MoveDirection, String> {
        match direction.trim() {
            "up" | "down" => {
                if target_step_id.map_or(false, |t| !t.trim().is_empty()) {
                    return Err("上移 / 下移不用选挪到哪一步".to_string());
                }
                Ok(if direction.trim() == "up" {
                    MoveDirection::Up
                } else {
                    MoveDirection::Down
                })
            }
            "to" => {
                let target = target_step_id
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| "要挪到某一步的后面，先选那一步".to_string())?;
                Ok(MoveDirection::To(target.to_string()))
            }
            other => Err(format!(
                "不认识的挪动方式「{other}」（只能选上移、下移或挪到某一步的后面）"
            )),
        }
    }
}

/// 一次人直接调整的落库结果：调整后的那一步（删除时是删掉之前的那一行）+ 写下的时间线
/// （服务层再发给界面）。
#[derive(Debug)]
pub struct StepEditLanded {
    pub step: Step,
    pub events: Vec<TaskEvent>,
}

impl CommandCenterService {
    /// 在最后追加一步（02 第 2 条）。`after` 不给或空着 = 依赖当前所有「后面没有别的步骤
    /// 依赖它」的步骤；给了就只依赖那几步。返回追加后的那一步。
    pub async fn append_step(
        self: &Arc<Self>,
        task_id: &str,
        content: &NewStepContent,
        after: Option<Vec<String>>,
    ) -> Result<Step, String> {
        self.append_step_as(task_id, content, after, ACTOR_USER)
            .await
    }

    /// [`Self::append_step`] 的本体：`actor` 记「这一版是谁改的」（人 / 主会话，v0.10.2 需求15
    /// 批次02 起主会话的 `add_step` 也走这里）。
    pub(crate) async fn append_step_as(
        self: &Arc<Self>,
        task_id: &str,
        content: &NewStepContent,
        after: Option<Vec<String>>,
        actor: &'static str,
    ) -> Result<Step, String> {
        let now = self.now();
        let after = after.filter(|ids| !ids.is_empty());
        let wanted = task_id.to_string();
        let content = content.clone();
        let landed = self
            .db(move |s| s.append_step(&wanted, &content, after.as_deref(), actor, now))
            .await?;
        let Some(landed) = landed else {
            return Err("没有找到这个任务".to_string());
        };
        // 追加了一步 = 任务又动起来了：从「已清过树」的名单里拿出去，收场时照常再清。
        self.rearm_worktree_sweep(task_id);
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 在某一步后面插入一步（02 第 4 条的「在后面插入」）：只依赖那一步，和它的其它下游并行。
    pub async fn insert_step(
        self: &Arc<Self>,
        task_id: &str,
        after_step_id: &str,
        content: &NewStepContent,
    ) -> Result<Step, String> {
        self.insert_step_as(task_id, after_step_id, content, ACTOR_USER)
            .await
    }

    /// [`Self::insert_step`] 的本体（`actor` 见 [`Self::append_step_as`]）。
    pub(crate) async fn insert_step_as(
        self: &Arc<Self>,
        task_id: &str,
        after_step_id: &str,
        content: &NewStepContent,
        actor: &'static str,
    ) -> Result<Step, String> {
        let now = self.now();
        let wanted = task_id.to_string();
        let anchor = after_step_id.to_string();
        let content = content.clone();
        let landed = self
            .db(move |s| s.insert_step_after(&wanted, &anchor, &content, actor, now))
            .await?;
        let Some(landed) = landed else {
            return Err("没有找到这个任务".to_string());
        };
        // 插入了一步 = 任务又动起来了：从「已清过树」的名单里拿出去，收场时照常再清。
        self.rearm_worktree_sweep(task_id);
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 编辑一步（02 第 4 条）：没给的字段不改，原地改这一行（id、编号都不动）。
    pub async fn update_step(
        self: &Arc<Self>,
        step_id: &str,
        patch: StepEditPatch,
    ) -> Result<Step, String> {
        self.update_step_as(step_id, patch, ACTOR_USER).await
    }

    /// [`Self::update_step`] 的本体（`actor` 见 [`Self::append_step_as`]）。
    pub(crate) async fn update_step_as(
        self: &Arc<Self>,
        step_id: &str,
        patch: StepEditPatch,
        actor: &'static str,
    ) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.edit_step(&wanted, &patch, actor, now))
            .await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 挪动一步（02 第 4 条）：上移 / 下移各挪一格，`To` 挪到某一步的后面。只动编号，不动依赖。
    pub async fn move_step(
        self: &Arc<Self>,
        step_id: &str,
        direction: MoveDirection,
    ) -> Result<Step, String> {
        self.move_step_as(step_id, direction, ACTOR_USER).await
    }

    /// [`Self::move_step`] 的本体（`actor` 见 [`Self::append_step_as`]）。
    pub(crate) async fn move_step_as(
        self: &Arc<Self>,
        step_id: &str,
        direction: MoveDirection,
        actor: &'static str,
    ) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.move_step(&wanted, &direction, actor, now))
            .await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 删掉一步（02 第 4 条，E2）：原来依赖它的步骤改成依赖「它自己的依赖」，时间线写明。
    /// 返回删掉之前的那一行。
    pub async fn remove_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        self.remove_step_as(step_id, ACTOR_USER).await
    }

    /// [`Self::remove_step`] 的本体（`actor` 见 [`Self::append_step_as`]）。
    pub(crate) async fn remove_step_as(
        self: &Arc<Self>,
        step_id: &str,
        actor: &'static str,
    ) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self.db(move |s| s.remove_step(&wanted, actor, now)).await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 暂缓一步（02 第 5 条，E39）：轮到它也不开跑，依赖它的照常等。不动方案、不记修订，
    /// 只写状态和时间线；随后的巡检只会更少跑，不急着推。
    pub async fn hold_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        self.hold_step_as(step_id, StopBy::User).await
    }

    /// [`Self::hold_step`] 的本体：`by` 记「谁暂缓的」（人 / 主会话——主会话的 `hold` 也走这里，
    /// 「停下的说明」里要分得清）。
    pub(crate) async fn hold_step_as(
        self: &Arc<Self>,
        step_id: &str,
        by: StopBy,
    ) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self.db(move |s| s.hold_step(&wanted, now, by)).await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 取消暂缓（02 第 5 条）：回到排队中；依赖满足的话随后的巡检照常开跑。
    pub async fn release_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self.db(move |s| s.release_step(&wanted, now)).await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }

    /// 从这一步克隆出一步（v0.10.3 需求10，确认49）：项目、执行者、工作树、会话四样带过来，
    /// 标题加「（续）」，指令空着等你或主智能体写。人在看板的「…」菜单里点。
    pub async fn clone_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.clone_step(&wanted, ACTOR_USER, now))
            .await?;
        let Some(landed) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.emit_all(&landed.events);
        self.tick().await;
        Ok(landed.step)
    }
}

impl Store {
    /// 在最后追加一步（事务的形状见本文件头）。任务不在了 → `Ok(None)`。
    pub fn append_step(
        &self,
        task_id: &str,
        content: &NewStepContent,
        after: Option<&[String]>,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some(task) = read_task(&tx, task_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        let before = read_steps(&tx, task_id)?;
        let known = read_known_projects(&tx, task_id)?;
        let mut new = fresh_step(&task, &known, content, now)?;
        let batch_no = before.iter().map(|s| s.batch_no).max().unwrap_or(1);
        new.id = fresh_user_step_id(&task.id, &used_ids(&before), batch_no);
        new.batch_no = batch_no;
        // 沿用谁的会话（v0.10.3 需求10）：先解析、校验（确认45），再抩会话与树；没写按默认（独占一棵自己的树）。
        let session_source = match session_ref_of(content) {
            Some(raw) => {
                let source = resolve_session_source(raw, &before)?;
                let agent = new
                    .agent_id
                    .clone()
                    .or_else(|| task.executor_agent_id.clone());
                validate_session_source(
                    source,
                    &format!("新步骤「{}」", new.title),
                    &new.project_path,
                    agent.as_deref(),
                    task.executor_agent_id.as_deref(),
                )?;
                Some(source)
            }
            None => None,
        };
        match session_source {
            Some(source) => apply_inherited_session(&mut new, source),
            None => {
                let (branch, group) = own_tree_of(&task, &new.id, new.batch_no);
                new.worktree_branch = branch;
                new.worktree_group = group;
            }
        }
        new.depends_on = match after {
            Some(ids) => ids.to_vec(),
            None => leaf_steps(&before),
        };
        let mut after_steps = before.clone();
        after_steps.push(new.clone());
        let at = after_steps.len() - 1;
        let cleaned = check_and_clean_deps(&after_steps)?;
        new.depends_on = cleaned[at].clone();
        after_steps[at] = new.clone();
        renumber_as_listed(&mut after_steps);
        new.position = after_steps[at].position;
        write_step_edit_rows(&tx, &before, &after_steps, &[])?;
        let summary = format!("追加 1 步「{}」", new.title);
        let text = format!("追加了步骤 {}「{}」", new.position, new.title);
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_APPEND,
            actor,
            &summary,
            Some(new.id.clone()),
            text,
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded { step: new, events }))
    }

    /// 在某一步后面插入一步（事务的形状见本文件头）。任务不在了 → `Ok(None)`；
    /// 接在哪一步后面的那一步不在了 → 一句给人看的原因。
    pub fn insert_step_after(
        &self,
        task_id: &str,
        after_step_id: &str,
        content: &NewStepContent,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some(task) = read_task(&tx, task_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        let before = read_steps(&tx, task_id)?;
        let Some(anchor) = before.iter().find(|s| s.id == after_step_id) else {
            return Err("没有找到要接在它后面的那一步".to_string());
        };
        let anchor_id = anchor.id.clone();
        let anchor_pos = anchor.position;
        let anchor_batch = anchor.batch_no;
        let known = read_known_projects(&tx, task_id)?;
        let mut new = fresh_step(&task, &known, content, now)?;
        new.id = fresh_user_step_id(&task.id, &used_ids(&before), anchor_batch);
        new.batch_no = anchor_batch;
        // 沿用谁的会话（v0.10.3 需求10）：同 append_step，先校验再抩；没写按默认（独占一棵自己的树）。
        let session_source = match session_ref_of(content) {
            Some(raw) => {
                let source = resolve_session_source(raw, &before)?;
                let agent = new
                    .agent_id
                    .clone()
                    .or_else(|| task.executor_agent_id.clone());
                validate_session_source(
                    source,
                    &format!("新步骤「{}」", new.title),
                    &new.project_path,
                    agent.as_deref(),
                    task.executor_agent_id.as_deref(),
                )?;
                Some(source)
            }
            None => None,
        };
        match session_source {
            Some(source) => apply_inherited_session(&mut new, source),
            None => {
                let (branch, group) = own_tree_of(&task, &new.id, new.batch_no);
                new.worktree_branch = branch;
                new.worktree_group = group;
            }
        }
        new.depends_on = vec![anchor_id];
        let at = before
            .iter()
            .position(|s| s.id == new.depends_on[0])
            .expect("刚找过")
            + 1;
        let mut after_steps = before.clone();
        after_steps.insert(at, new.clone());
        let cleaned = check_and_clean_deps(&after_steps)?;
        new.depends_on = cleaned[at].clone();
        after_steps[at] = new.clone();
        renumber_as_listed(&mut after_steps);
        new.position = after_steps[at].position;
        write_step_edit_rows(&tx, &before, &after_steps, &[])?;
        let summary = format!("插入 1 步「{}」", new.title);
        let text = format!(
            "插入了步骤 {}「{}」（接在第 {anchor_pos} 步后面）",
            new.position, new.title
        );
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_INSERT,
            actor,
            &summary,
            Some(new.id.clone()),
            text,
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded { step: new, events }))
    }

    /// 编辑一步（事务的形状见本文件头）：原地改这一行，id 与编号不动。这一步不在了 → `Ok(None)`。
    pub fn edit_step(
        &self,
        step_id: &str,
        patch: &StepEditPatch,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, before)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        ensure_editable_step(&step)?;
        let mut next = step.clone();
        if let Some(title) = &patch.title {
            next.title = clean_text(title, "要给这一步写个标题")?;
        }
        if let Some(instruction) = &patch.instruction {
            next.instruction = clean_text(instruction, "要给这一步写上本步内容")?;
        }
        if let Some(project) = &patch.project {
            let known = read_known_projects(&tx, &task.id)?;
            next.project_path = project_of_task(&task, &known, project)?;
        }
        if let Some(agent) = &patch.agent_id {
            if clean_optional(agent.as_deref()).is_some() {
                ensure_per_step_agent(&task)?;
            }
            next.agent_id = clean_optional(agent.as_deref());
        }
        if patch.provider.is_some() || patch.model.is_some() {
            let provider = patch
                .provider
                .as_ref()
                .map(|v| clean_optional(v.as_deref()));
            let model = patch.model.as_ref().map(|v| clean_optional(v.as_deref()));
            let (provider, model) = match (provider.flatten(), model.flatten()) {
                (None, None) => (None, None),
                (Some(p), Some(m)) => (Some(p), Some(m)),
                _ => {
                    return Err("要给这一步选模型，服务商和模型都要选上；要清掉就都清掉".to_string())
                }
            };
            next.provider = provider;
            next.model = model;
        }
        if let Some(deps) = &patch.depends_on {
            // 依赖写法（v0.10.3 需求3 第 2 件）：序号、方案 id、id 尾巴都认，落库成真实 id；
            // 认不出的原样留着，让下面的校验以同一句「不存在」退回。
            next.depends_on = deps
                .iter()
                .map(|dep| {
                    super::reply_parse::resolve_step_ref(&before, &task.id, dep)
                        .map(|found| found.id.clone())
                        .unwrap_or_else(|| dep.clone())
                })
                .collect();
        }
        // 会话一栏（v0.10.3 需求10，验收 7）：`Some(None)` = 改回新会话；`Some(Some(引用))` = 沿用那一步。
        // 树跟着会话走（还没备树——可编辑的步骤都没开跑，路径必为空）。
        if let Some(session) = &patch.session {
            match session {
                Some(raw) => {
                    let raw = raw.trim();
                    let source = resolve_session_source(raw, &before)?;
                    let agent = next
                        .agent_id
                        .clone()
                        .or_else(|| task.executor_agent_id.clone());
                    validate_session_source(
                        source,
                        &next.label(),
                        &next.project_path,
                        agent.as_deref(),
                        task.executor_agent_id.as_deref(),
                    )?;
                    apply_inherited_session(&mut next, source);
                }
                None => {
                    next.session_id = None;
                    next.session_from = None;
                    let (branch, group) = own_tree_of(&task, &next.id, next.batch_no);
                    next.worktree_branch = branch;
                    next.worktree_group = group;
                }
            }
        }
        next.updated_at = now;
        let at = before
            .iter()
            .position(|s| s.id == next.id)
            .expect("读出来的");
        let mut after_steps = before.clone();
        after_steps[at] = next.clone();
        let cleaned = check_and_clean_deps(&after_steps)?;
        next.depends_on = cleaned[at].clone();
        after_steps[at] = next.clone();
        renumber_as_listed(&mut after_steps);
        next.position = after_steps[at].position;
        write_step_edit_rows(&tx, &before, &after_steps, &[])?;
        let summary = format!("改了步骤 {}「{}」", next.position, next.title);
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_EDIT,
            actor,
            &summary,
            Some(next.id.clone()),
            summary.clone(),
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded { step: next, events }))
    }

    /// 挪动一步（事务的形状见本文件头）：只动编号，不动依赖。这一步不在了 → `Ok(None)`。
    pub fn move_step(
        &self,
        step_id: &str,
        direction: &MoveDirection,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, before)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        ensure_editable_step(&step)?;
        let at = before
            .iter()
            .position(|s| s.id == step.id)
            .expect("读出来的");
        let mut after_steps = before.clone();
        let moved_row = after_steps.remove(at);
        let insert_at = match direction {
            MoveDirection::Up => at
                .checked_sub(1)
                .ok_or_else(|| "这一步已经排最前面了".to_string())?,
            MoveDirection::Down => {
                if at + 1 >= before.len() {
                    return Err("这一步已经排最后面了".to_string());
                }
                at + 1
            }
            MoveDirection::To(target) => {
                if target == &step.id {
                    return Err("不能挪到它自己后面".to_string());
                }
                // 目标在它后面时，它拿出来之后目标的位置会前移一格——按 id 重找。
                let target_at = after_steps
                    .iter()
                    .position(|s| &s.id == target)
                    .ok_or_else(|| "没有找到要挪到它后面的那一步".to_string())?;
                target_at + 1
            }
        };
        after_steps.insert(insert_at, moved_row.clone());
        renumber_as_listed(&mut after_steps);
        write_step_edit_rows(&tx, &before, &after_steps, &[])?;
        let landed_row = after_steps
            .iter()
            .find(|s| s.id == step.id)
            .expect("挪动的那一步还在");
        let summary = format!(
            "把步骤 {}「{}」挪到第 {} 位",
            step.position, step.title, landed_row.position
        );
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_MOVE,
            actor,
            &summary,
            Some(step.id.clone()),
            summary.clone(),
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded {
            step: landed_row.clone(),
            events,
        }))
    }

    /// 删掉一步（事务的形状见本文件头）：原来依赖它的步骤改成依赖「它自己的依赖」。
    /// 这一步不在了 → `Ok(None)`。返回删掉之前的那一行。
    pub fn remove_step(
        &self,
        step_id: &str,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, before)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        ensure_editable_step(&step)?;
        // 下游的依赖上提（E2）：把「依赖它」换成「它依赖的」，重复的去掉。
        let mut after_steps: Vec<Step> = Vec::with_capacity(before.len());
        let mut lifted: Vec<(Step, Vec<String>)> = Vec::new();
        for existing in &before {
            if existing.id == step.id {
                continue;
            }
            let mut next = existing.clone();
            if next.depends_on.iter().any(|d| d == &step.id) {
                let raised: Vec<String> = next
                    .depends_on
                    .iter()
                    .filter(|d| *d != &step.id)
                    .chain(step.depends_on.iter())
                    .cloned()
                    .collect();
                next.depends_on = deduped(raised);
                lifted.push((next.clone(), next.depends_on.clone()));
            }
            after_steps.push(next);
        }
        check_and_clean_deps(&after_steps)?;
        renumber_as_listed(&mut after_steps);
        write_step_edit_rows(&tx, &before, &after_steps, &[step.id.clone()])?;
        // 删掉的步骤不会再等人：它没解决的「停下的说明」一并标掉（行留着当历史）。
        resolve_open_step_stops(&tx, &step.id, None, now)?;
        // 时间线写删除那一刻各步的编号（旧号是当时的事实）。
        let mut text = format!("移除了步骤 {}「{}」", step.position, step.title);
        if !lifted.is_empty() {
            let parts: Vec<String> = lifted
                .iter()
                .map(|(lifted_step, deps)| {
                    if deps.is_empty() {
                        format!(
                            "步骤 {}「{}」改为不依赖别的步骤",
                            lifted_step.position, lifted_step.title
                        )
                    } else {
                        let onto: Vec<String> = deps
                            .iter()
                            .filter_map(|id| before.iter().find(|s| &s.id == id))
                            .map(|dep| format!("步骤 {}「{}」", dep.position, dep.title))
                            .collect();
                        format!(
                            "步骤 {}「{}」改为依赖{}",
                            lifted_step.position,
                            lifted_step.title,
                            onto.join("、")
                        )
                    }
                })
                .collect();
            text.push_str(&format!("，原来依赖它的{}", parts.join("、")));
        }
        let summary = format!("移除 1 步「{}」", step.title);
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_REMOVE,
            actor,
            &summary,
            Some(step.id.clone()),
            text,
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded {
            step: step.clone(),
            events,
        }))
    }

    /// 暂缓一步（02 第 5 条，E39）：`Queued` / `Ready` → `Paused`。不动方案、不记修订，
    /// 时间线记 `step_paused`；任务状态按步骤重算（已暂缓算「没结束」，一批里只剩它
    /// 时任务不转「已完成」）。这一步不在了 → `Ok(None)`。
    pub fn hold_step(
        &self,
        step_id: &str,
        now: i64,
        by: StopBy,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, _)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        ensure_holdable_step(&step)?;
        let mut next = step.clone();
        next.status = StepStatus::Paused;
        next.updated_at = now;
        update_step_row(&tx, &next, None)?;
        refresh_task_status(&tx, &task.id, now)?;
        // 暂缓也是「停下来等人」：面板上要说清为什么要处理（02 的 17.1）。
        resolve_open_step_stops(&tx, &step.id, None, now)?;
        insert_stop_row(
            &tx,
            &task.id,
            &step.id,
            StopKind::Paused,
            &format!("{}已暂缓", step.label()),
            Some("取消暂缓，或跳过这一步"),
            by,
            now,
            None,
        )?;
        let event = insert_event_row(
            &tx,
            &NewEvent::new(
                &task.id,
                Some(&step.id),
                "step_paused",
                format!("暂缓了步骤 {}「{}」", step.position, step.title),
                None,
                now,
            ),
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded {
            step: next,
            events: vec![event],
        }))
    }

    /// 取消暂缓（02 第 5 条）：`Paused` → `Queued`（依赖还没满足就先排队等着）。
    /// 不动方案、不记修订，时间线记 `step_released`。这一步不在了 → `Ok(None)`。
    pub fn release_step(&self, step_id: &str, now: i64) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, _)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        if step.status != StepStatus::Paused {
            return Err(format!("{}还没暂缓，不用取消", step.label()));
        }
        let mut next = step.clone();
        next.status = StepStatus::Queued;
        next.updated_at = now;
        update_step_row(&tx, &next, None)?;
        refresh_task_status(&tx, &task.id, now)?;
        // 回到排队不在「回到执行中」那一组里，暂停的说明在这里收口。
        resolve_open_step_stops(&tx, &step.id, None, now)?;
        let event = insert_event_row(
            &tx,
            &NewEvent::new(
                &task.id,
                Some(&step.id),
                "step_released",
                format!(
                    "步骤 {}「{}」取消暂缓，回到排队中",
                    step.position, step.title
                ),
                None,
                now,
            ),
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded {
            step: next,
            events: vec![event],
        }))
    }

    /// 从这一步克隆出一步（v0.10.3 需求10，确认49 / 验收 10）：项目、执行者、工作树、会话四样带过来，
    /// 标题加「（续）」，指令空着等你或主智能体写（引擎对指令为空的步骤不开跑，写上才派）。这一步不在了 →
    /// `Ok(None)`。
    pub fn clone_step(
        &self,
        step_id: &str,
        actor: &'static str,
        now: i64,
    ) -> Result<Option<StepEditLanded>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task, before)) = read_steps_for_step(&tx, step_id)? else {
            return Ok(None);
        };
        ensure_adjustable(&task)?;
        // 克隆的意义在带着会话往下做：来源没有会话（没开跑过）就没有可带的，直接说清。
        // 不在跑的校验与方案落地同一份（确认45）：还在跑的等它停（界面上这一项也只对带会话的步骤出）。
        validate_session_source(
            &step,
            &format!("克隆「{}」出来的一步", step.title),
            &step.project_path,
            step.agent_id.as_deref(),
            task.executor_agent_id.as_deref(),
        )?;
        let batch_no = before.iter().map(|s| s.batch_no).max().unwrap_or(1);
        let mut new = Step::new(
            String::new(),
            &task.id,
            0,
            format!("{}（续）", step.title),
            String::new(),
            step.project_path.clone(),
            Vec::new(),
            step.agent_id.clone(),
            now,
        );
        new.batch_no = batch_no;
        new.id = fresh_user_step_id(&task.id, &used_ids(&before), batch_no);
        // 四样带过来：项目（上面已带）、执行者（已带）、工作树与会话（同样抩来源的）。
        apply_inherited_session(&mut new, &step);
        new.depends_on = leaf_steps(&before);
        let mut after_steps = before.clone();
        after_steps.push(new.clone());
        let at = after_steps.len() - 1;
        let cleaned = check_and_clean_deps(&after_steps)?;
        new.depends_on = cleaned[at].clone();
        after_steps[at] = new.clone();
        renumber_as_listed(&mut after_steps);
        new.position = after_steps[at].position;
        write_step_edit_rows(&tx, &before, &after_steps, &[])?;
        let summary = format!(
            "从第 {} 步「{}」克隆出一步「{}」（会话与树带着，指令待写）",
            step.position, step.title, new.title
        );
        let events = land_step_edit(
            &tx,
            &task,
            &after_steps,
            SOURCE_CLONE,
            actor,
            &summary,
            Some(new.id.clone()),
            format!(
                "克隆了步骤 {}「{}」（源：第 {} 步「{}」）",
                new.position, new.title, step.position, step.title
            ),
            now,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(StepEditLanded { step: new, events }))
    }
}

// ── 守卫与校验（说人话） ──────────────────────────────────────────────────

/// 任务此刻能不能直接调整（02 第 3 节）：进不来的原因写给用户看。
fn ensure_adjustable(task: &Task) -> Result<(), String> {
    match task.status {
        TaskStatus::Active | TaskStatus::Attention => Ok(()),
        TaskStatus::Pending => Err("这个任务还没有方案，等主智能体出完方案再调整".to_string()),
        TaskStatus::Dispatching => {
            Err("主智能体正在出方案或调整方案，等它出完再调整，免得和它撞车".to_string())
        }
        TaskStatus::Confirming => {
            Err("方案还在等人确认，点了「开始执行」之后才能直接调整".to_string())
        }
        TaskStatus::Done => Err(format!(
            "{ERR_TASK_DONE}任务已完成，不能直接调整；要接着安排，用「安排下一批」"
        )),
        TaskStatus::Cancelled => Err("任务已取消，不能直接调整".to_string()),
    }
}

/// 这一步此刻能不能直接调整（contract.md 第 3 节）：排队中 / 就绪 / 已暂缓的可以；
/// 执行中的要先打断，已结束的照旧只读。
fn ensure_editable_step(step: &Step) -> Result<(), String> {
    match step.status {
        StepStatus::Queued | StepStatus::Ready | StepStatus::Paused => Ok(()),
        StepStatus::Running => Err(format!("{}已经在做了，要改先打断", step.label())),
        other => Err(format!(
            "{}已经「{}」，不能直接调整",
            step.label(),
            other.label()
        )),
    }
}

/// 这一步此刻能不能暂缓（contract.md 第 3 节）：只有排队中 / 就绪的；执行中的要先打断。
fn ensure_holdable_step(step: &Step) -> Result<(), String> {
    match step.status {
        StepStatus::Queued | StepStatus::Ready => Ok(()),
        StepStatus::Paused => Err(format!("{}已经暂缓了，不用再暂缓", step.label())),
        StepStatus::Running => Err(format!("{}已经在做了，要暂缓先打断", step.label())),
        other => Err(format!(
            "{}已经「{}」，不能暂缓",
            step.label(),
            other.label()
        )),
    }
}

/// 按步骤选执行者只对「分步指定」的任务开放（02 第 2 条第 5 点，决策清单 E25 / E27；
/// 和 `step_agent.rs::set_step_agent` 同一条规矩、同一句话）。统一执行者的任务改内容、依赖、
/// 顺序、删除都行，就是不能给单步挑执行者。
fn ensure_per_step_agent(task: &Task) -> Result<(), String> {
    if task.executor_mode != ExecutorMode::PerStep {
        return Err(format!(
            "这个任务是{}，不能按步骤选执行者；要分步指定，请新建任务并在建任务时选「{}」",
            ExecutorMode::Unified.label(),
            ExecutorMode::PerStep.label()
        ));
    }
    Ok(())
}

/// 这一步的项目目录（02 第 2 条）：和分派者方案校验同一套规矩——在任务的可用清单里就照清单的
/// 写法用（建任务那一刻它已经是真目录）；清单外的必须是本机真实存在的目录（返回登记簿口径的
/// 规范路径）。任务限定了范围的还必须在范围内。
fn project_of_task(task: &Task, known: &[KnownProject], raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("要给这一步选一个项目目录".to_string());
    }
    let wanted = normalize_path(raw);
    if !task.project_scope.is_empty()
        && !task
            .project_scope
            .iter()
            .any(|scope| normalize_path(scope) == wanted)
    {
        return Err(format!(
            "这个任务限定了项目范围，不能把这一步放到范围外的目录「{raw}」"
        ));
    }
    if let Some(known) = known.iter().find(|p| normalize_path(&p.path) == wanted) {
        return Ok(known.path.clone());
    }
    match existing_dir(raw) {
        Some(entry) => Ok(entry.path),
        None => Err(format!("「{raw}」不是本机存在的目录")),
    }
}

/// 去掉首尾空白；空串当作没有。
fn clean_optional(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// 一段必填文字（说人话）：去掉首尾空白，空了报 `why`。
fn clean_text(value: &str, why: &str) -> Result<String, String> {
    let cleaned = value.trim();
    if cleaned.is_empty() {
        return Err(why.to_string());
    }
    Ok(cleaned.to_string())
}

/// 依赖校验（02 第 3 节，与整份方案的 [`super::reply_parse::validate_plan`] 共用同一套规则）：
/// 依赖要存在、不能是自己、不能成环；顺带把重复的去掉，按 `steps` 的顺序返回。
fn check_and_clean_deps(steps: &[Step]) -> Result<Vec<Vec<String>>, String> {
    let edges: Vec<(String, Vec<String>)> = steps
        .iter()
        .map(|s| (s.id.clone(), s.depends_on.clone()))
        .collect();
    checked_deps(&edges)
}

/// 当前方案里「后面没有别的步骤依赖它」的步骤（追加默认接在它们后面，02 第 2 条）。
fn leaf_steps(steps: &[Step]) -> Vec<String> {
    steps
        .iter()
        .filter(|s| !steps.iter().any(|other| other.depends_on.contains(&s.id)))
        .map(|s| s.id.clone())
        .collect()
}

/// 人直接追加 / 插入的新步骤 id：`<任务 id>-u<n>`（第 2 批起带批次前缀），`n` 取第一个空位——
/// 不和任何批次的步骤撞，也就不会带 `~n` 后缀（那只在真撞名时才有）。
fn fresh_user_step_id(task_id: &str, used: &[String], batch_no: u32) -> String {
    let mut n = 1;
    loop {
        let base = if batch_no > 1 {
            format!("{task_id}-b{batch_no}-u{n}")
        } else {
            format!("{task_id}-u{n}")
        };
        if !used.contains(&base) {
            return base;
        }
        n += 1;
    }
}

fn used_ids(steps: &[Step]) -> Vec<String> {
    steps.iter().map(|s| s.id.clone()).collect()
}

/// 开了 Worktree 模式的任务：追加 / 插入的步骤默认独占一棵树（界面的表单里没有选「共用 / 不用」的
/// 地方，所以一律独占；没标的就是独占一棵，和方案里的规矩一致）。树名与方案落地同一套规则（[`plan_worktree_columns`]，`WorktreeUse::Own`）——步骤
/// id 的尾巴（u<n>）当方案 id 用、批次号按这一步实际落的批次，和方案里的步骤不会重名（id 的尾巴
/// 对任务里的步骤唯一）。插在共用组中间的也不并组：界面的表单没有选「共用 / 不用」的地方，要共用
/// 走让主智能体调整方案那条路。没开模式的任务一个字段不动。
fn own_tree_of(task: &Task, step_id: &str, batch_no: u32) -> (Option<String>, Option<String>) {
    if !task.worktree_mode {
        return (None, None);
    }
    let slug = step_id.rsplit('-').next().unwrap_or(step_id);
    plan_worktree_columns(&task.id, slug, batch_no, &WorktreeUse::Own)
}

/// 追加 / 插入的一步先在这里成形：内容校验（标题、本步内容、项目目录）都过了才继续；
/// id、编号、批次号由调用方随后定。
fn fresh_step(
    task: &Task,
    known: &[KnownProject],
    content: &NewStepContent,
    now: i64,
) -> Result<Step, String> {
    let title = clean_text(&content.title, "要给这一步写个标题")?;
    let instruction = clean_text(&content.instruction, "要给这一步写上本步内容")?;
    let project = project_of_task(task, known, &content.project)?;
    let agent_id = clean_optional(content.agent_id.as_deref());
    if agent_id.is_some() {
        ensure_per_step_agent(task)?;
    }
    let (provider, model) = match (
        clean_optional(content.provider.as_deref()),
        clean_optional(content.model.as_deref()),
    ) {
        (None, None) => (None, None),
        (Some(p), Some(m)) => (Some(p), Some(m)),
        _ => return Err("要给这一步选模型，服务商和模型都要选上".to_string()),
    };
    let mut step = Step::new(
        String::new(),
        &task.id,
        0,
        title,
        instruction,
        project,
        Vec::new(),
        agent_id,
        now,
    );
    step.provider = provider;
    step.model = model;
    Ok(step)
}

fn deduped(mut deps: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(deps.len());
    for dep in deps.drain(..) {
        if !out.contains(&dep) {
            out.push(dep);
        }
    }
    out
}

/// 新内容里写的「沿用谁的会话」引用：去空白，空串 = 没写（新会话）。
fn session_ref_of(content: &NewStepContent) -> Option<&str> {
    content
        .session_from
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
}

/// 「沿用谁的会话」的引用解析成步骤行：先按步骤 id 找，再按显示序号找（界面与主智能体都可能给序号）。
/// 都对不上时说人话（把现在的步骤列出来）。
fn resolve_session_source<'a>(raw: &str, steps: &'a [Step]) -> Result<&'a Step, String> {
    let listed = || {
        steps
            .iter()
            .map(|s| format!("第 {} 步「{}」", s.position, s.title))
            .collect::<Vec<_>>()
            .join("、")
    };
    if let Some(step) = steps.iter().find(|s| s.id == raw) {
        return Ok(step);
    }
    if let Ok(position) = raw.parse::<u32>() {
        if let Some(step) = steps.iter().find(|s| s.position == position) {
            return Ok(step);
        }
        return Err(format!(
            "任务里没有第 {position} 步，不能沿用它的会话。它现在有：{}",
            listed()
        ));
    }
    Err(format!(
        "任务里没有「{raw}」这一步，不能沿用它的会话。它现在有：{}",
        listed()
    ))
}

// ── 事务里的读写小件 ────────────────────────────────────────────────────

fn read_task(conn: &Connection, task_id: &str) -> Result<Option<Task>, String> {
    query_one(
        conn,
        &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
        params![task_id],
        row_task,
    )
}

fn read_steps(conn: &Connection, task_id: &str) -> Result<Vec<Step>, String> {
    query_all(
        conn,
        &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
        params![task_id],
        row_step,
    )
}

/// 一个任务的全部步骤（按显示序号）——别的事务里也要读这一份（主会话跳过之后记修订的快照）。
pub(crate) fn steps_of_task(conn: &Connection, task_id: &str) -> Result<Vec<Step>, String> {
    read_steps(conn, task_id)
}

/// 事务里读这一步、它的任务和任务的全部步骤（按显示序号）。
fn read_steps_for_step(
    conn: &Connection,
    step_id: &str,
) -> Result<Option<(Step, Task, Vec<Step>)>, String> {
    let Some(step) = query_one(
        conn,
        &format!("SELECT {STEP_COLS} FROM steps WHERE id = ?1"),
        params![step_id],
        row_step,
    )?
    else {
        return Ok(None);
    };
    let Some(task) = read_task(conn, &step.task_id)? else {
        return Err("没有找到这个步骤所属的任务".to_string());
    };
    let all = read_steps(conn, &step.task_id)?;
    Ok(Some((step, task, all)))
}

/// 事务里读这个任务建好时解析好的可用项目清单（项目校验用，见 [`project_of_task`]）。
fn read_known_projects(conn: &Connection, task_id: &str) -> Result<Vec<KnownProject>, String> {
    let raw: Option<String> = query_one(
        conn,
        "SELECT known_projects FROM tasks WHERE id = ?1",
        params![task_id],
        |row| row.get(0),
    )?;
    match raw.filter(|text| !text.trim().is_empty()) {
        Some(raw) => from_json(&raw),
        None => Ok(Vec::new()),
    }
}

/// 一次直接调整的事务收尾：任务状态按 02 第 4 节的规则表定（人工审核 / 分步指定 / 第一次的
/// 确认还欠着的回「方案待确认」并清掉确认标记，其余按步骤重算）、记一版方案修订
/// （`actor` 记 user，快照是调整后的完整方案）、写时间线。返回写下的时间线（服务层发给界面）。
fn land_step_edit(
    conn: &Connection,
    task: &Task,
    after: &[Step],
    source: &'static str,
    actor: &'static str,
    summary: &str,
    step_id: Option<String>,
    text: String,
    now: i64,
) -> Result<Vec<TaskEvent>, String> {
    let queued = after
        .iter()
        .filter(|s| s.status == StepStatus::Queued)
        .count();
    let reconfirm = confirm::confirm_after_adjustment(task) && queued > 0;
    if reconfirm {
        let mut next = task.clone();
        next.status = TaskStatus::Confirming;
        next.updated_at = now;
        update_task_row(conn, &next)?;
        set_plan_confirmed(conn, &next.id, false)?;
    } else {
        refresh_task_status(conn, &task.id, now)?;
    }
    let revision = NewPlanRevision {
        source,
        actor,
        reason: None,
        summary: summary.to_string(),
        plan_json: plan_snapshot_json(after),
        settings_json: None,
    };
    let revision_no = insert_plan_revision(conn, &task.id, &revision, now)?;
    let mut events = vec![NewEvent::new(
        &task.id,
        step_id.as_deref(),
        "plan_revision",
        text,
        Some(serde_json::json!({
            "revision": revision_no,
            "summary": summary,
            "actor": ACTOR_USER,
            "source": source,
        })),
        now,
    )];
    if reconfirm {
        events.push(NewEvent::new(
            &task.id,
            None,
            confirm::AWAITING_CONFIRMATION,
            confirm::awaiting_confirmation_text(queued, true),
            None,
            now,
        ));
    }
    let mut written = Vec::with_capacity(events.len());
    for ev in &events {
        written.push(insert_event_row(conn, ev)?);
    }
    Ok(written)
}

/// 把调整后的步骤行写回（没改动的行不动，02 第 4 条第 6 点）：新行 INSERT；内容变了的原行整行
/// 覆盖；只是编号变了的行只改 `position` 那一列；`deleted` 里的删掉。`before` 是改动前的全部行。
fn write_step_edit_rows(
    conn: &Connection,
    before: &[Step],
    after: &[Step],
    deleted: &[String],
) -> Result<(), String> {
    for id in deleted {
        conn.execute("DELETE FROM steps WHERE id = ?1", params![id])
            .map_err(db_err)?;
    }
    for step in after {
        let Some(old) = before.iter().find(|b| b.id == step.id) else {
            insert_step_row(conn, step)?;
            continue;
        };
        if old == step {
            continue; // 整行没动（含编号）：不写。
        }
        if same_row_except_position(old, step) {
            conn.execute(
                "UPDATE steps SET position = ?2 WHERE id = ?1",
                params![step.id, i64::from(step.position)],
            )
            .map_err(db_err)?;
        } else {
            update_step_row(conn, step, None)?;
        }
    }
    Ok(())
}

/// 两行是不是只差了编号。
fn same_row_except_position(a: &Step, b: &Step) -> bool {
    let mut a = a.clone();
    let mut b = b.clone();
    a.position = 0;
    b.position = 0;
    a == b
}

/// 挪动方向怎么从命令层的两个字段解析出来：现在就钉住，命令层（下一步）只管转手。
#[cfg(test)]
mod tests {
    use super::MoveDirection;

    #[test]
    fn move_direction_parses_the_three_ways() {
        assert!(matches!(
            MoveDirection::parse("up", None),
            Ok(MoveDirection::Up)
        ));
        assert!(matches!(
            MoveDirection::parse(" down ", None),
            Ok(MoveDirection::Down)
        ));
        assert_eq!(
            MoveDirection::parse("to", Some(" step-1 ")).unwrap(),
            MoveDirection::To("step-1".into()),
            "目标步骤的空白也去掉"
        );
        assert!(MoveDirection::parse("to", None).is_err(), "没选挪到哪一步");
        assert!(MoveDirection::parse("to", Some("  ")).is_err());
        assert!(
            MoveDirection::parse("up", Some("step-1")).is_err(),
            "上移不带目标"
        );
        assert!(MoveDirection::parse("sideways", None).is_err());
    }
}
