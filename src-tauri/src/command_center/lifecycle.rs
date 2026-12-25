//! 请分派者做事的入口这一头：建任务（表单新建、从会话里一句话发起）、落新任务、打开主智能体的会话、重新分派。
//! 重试循环和方案落地在 `dispatch.rs`。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出，只搬位置、不改逻辑。

use std::sync::Arc;

use super::batch::DispatchJob;
use super::engine;
use super::launcher::{Role, SendRequest};
use super::model::*;
use super::talk;
use super::CommandCenterService;

impl CommandCenterService {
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
            let _ = me.run_dispatch(id, DispatchJob::Initial, None).await;
        });
        Ok(task)
    }

    /// 在会话里发起任务（v0.10.0 装包后第七轮反馈第 1 条，用户原话：「可以通过会话直接发起任务」；裁决：
    /// 「是取默认值，只是现在任务发起有做什么和验收标准，如果用户的会话中提炼不出验收标准，agent需要问一下
    /// 用户，用户可以让选择不填」）：任务以「待分派」建好（方案还没有），`message` 直接发给主智能体——
    /// 它是这条会话的第一句，人看得见、答话实时可见。主智能体这一轮就把完整方案交上来（动作块或
    /// `jishu_action` 工具，`talk::TalkAction::Plan`），引擎当场校验、落地（`talk::finish_lead_reply`）。
    ///
    /// `message` 可以和目标（`req.goal`）不是同一句（第八轮反馈第 3 条：发起页是常规会话页的输入框，
    /// 那句话里可能带附件说明、点名的技能）——目标是要做成什么，`message` 是原样发给主智能体的话。
    ///
    /// `pending_key`（v0.10.2 需求2 第 3 件）：前端发起那一次按普通发送起了直播，这一轮要用它的编号——
    /// 事件按同一个键发给前端，前端起的那条直播才接得上。不给（看板表单那条路没有前端直播）才自己造一个。
    pub async fn start_task_from_conversation(
        self: &Arc<Self>,
        req: CreateTaskRequest,
        message: &str,
        pending_key: Option<&str>,
    ) -> Result<Task, String> {
        let message = message.trim();
        if message.is_empty() {
            return Err("先说说想完成什么".to_string());
        }
        let task = self
            .insert_new_task(
                req,
                TaskStatus::Pending,
                "任务已创建，主智能体正在准备方案".to_string(),
            )
            .await?;
        let me = Arc::clone(self);
        let id = task.id.clone();
        let first = message.to_string();
        let key = pending_key.map(str::to_string);
        self.spawn_job(async move {
            me.open_lead_conversation(&id, &first, key.as_deref()).await;
        });
        Ok(task)
    }

    /// 新建任务（v0.10.1「出方案改成一段」第三段 2，用户：「看板发起和会话发起任务，在后台处理是一样的，
    /// 只是呈现有区别」）：`first_message` 给了且非空 → 和「在会话里发起」同一条路（[`Self::start_task_from_conversation`]）——
    /// 任务以「还没有方案」建好，那句话（前端按界面语言把用户的意图整理好）原样发给主智能体，后面附上说明块；
    /// 没给 → 原来的行为（[`Self::create_task`]：直接出考卷），一个字不变。
    pub async fn create_task_with_first_message(
        self: &Arc<Self>,
        req: CreateTaskRequest,
        first_message: Option<&str>,
    ) -> Result<Task, String> {
        let message = first_message.map(str::trim).filter(|m| !m.is_empty());
        match message {
            Some(message) => self.start_task_from_conversation(req, message, None).await,
            None => self.create_task(req).await,
        }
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
        // 集成分支（v0.10.2 需求16，E19）：开了 Worktree 模式的任务记一条——建任务时主检出所在的分支，
        // 步骤的树从它拉、做完合回它。「主检出」取项目范围里的第一个；没限定范围取清单里排最前的
        // （建任务那一刻清单就按最近活跃排）。读不到（不是 git 项目之类）留空，第一次备树时按项目
        // 当时的分支兜底写上。
        let integration_branch = if req.worktree_mode {
            let primary = req
                .project_scope
                .iter()
                .map(|p| p.trim().to_string())
                .find(|p| !p.is_empty())
                .or_else(|| req.known_projects.first().map(|p| p.path.clone()));
            match primary {
                Some(path) => {
                    let branch = crate::git_worktree::current_branch(std::path::Path::new(&path))
                        .await
                        .ok()
                        .flatten()
                        .filter(|b| !b.trim().is_empty());
                    if branch.is_none() {
                        log::info!(
                            "[command-center] 建任务时没能在 {path} 读到分支，集成分支等第一次备树时再记"
                        );
                    }
                    branch
                }
                None => None,
            }
        } else {
            None
        };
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
            executor_mode: req.executor_mode,
            plan_summary: None,
            // 「直接开始执行」按人勾的存（v0.10.3 需求1：执行者方式没了，确认门只看这个开关和审批档；
            // 默认值还是设置里那一项，确认29）。
            auto_run: req.auto_run,
            // 还没有方案，谈不上确认过；方案一落地就按落地结果写（`store::write_plan_rows`）。
            plan_confirmed: false,
            // 还没有方案，谈不上第几版。
            plan_revision: 0,
            last_plan_issue: None,
            // Worktree 模式与集成分支（v0.10.2 需求16）：任务级，建任务时定，之后不改。
            worktree_mode: req.worktree_mode,
            integration_branch,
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
    /// `pending_key`：前端发起那一次起的直播用的编号（前端按普通发送先画了「正在赶来」，这一轮要接在那条直播上）；
    /// 不给才自己造。
    pub(super) async fn open_lead_conversation(
        self: Arc<Self>,
        task_id: &str,
        message: &str,
        pending_key: Option<&str>,
    ) {
        let wanted = task_id.to_string();
        let Ok((task, context, steps, records, tags)) = self
            .db(move |s| {
                let task = s.get_task(&wanted)?;
                let context = s.load_task_context(&wanted)?;
                let steps = s.list_steps(&wanted)?;
                // 【执行者推荐】的取料（v0.10.3 需求1）：台账按任务范围读（走查 B6）。
                let tags = s.list_agent_tags()?;
                let (scope_agents, scope_roles) =
                    super::agent_dataset::task_record_scope(&task, &steps, &tags);
                let records = s.list_dispatch_records_for(&scope_agents, &scope_roles)?;
                Ok((task, context, steps, records, tags))
            })
            .await
        else {
            return;
        };
        // 动作怎么交（调 jishu_action 工具 / 把动作块写在回复里）按接入层的判定选，和人在分派者会话里说话
        //（`service::lead_talk_block`）是同一个判定（只问能力位不问身份，v0.10.0 终审 Z-P1-7）。
        // 以前这里写死了不带工具的措辞：在会话里发起的任务，主智能体明明带着工具，却被要求把动作块写在
        // 回复里——2026-12-11 集中测试里模型照着写了一段话、没带动作块，任务一直停在「定验收标准」。
        // 出方案要用的材料（v0.10.1 第三段 1）：任务还没有方案时说明块里带上考卷上的那几样。
        let used: Vec<String> = steps.iter().map(|s| s.project_path.clone()).collect();
        let plan_materials = talk::PlanMaterials::of_task(&task, &context, &used, &records, &tags);
        let block = talk::talk_context_block_with(
            &task,
            &[],
            self.lead_handoff(&task),
            &plan_materials,
            // 在会话里发起的第一句：任务才建，「自你上次看过以后」还没有内容；后面每轮由
            // `lead_talk_block` 按时间线带上。
            &super::lead_view::LeadExtras::default(),
        );
        // 前端发起那一次起的直播用的编号（事件按它发给前端，直播才接得上）；没给才自己造。
        let key = pending_key
            .map(str::to_string)
            .unwrap_or_else(engine::new_pending_key);
        self.begin_lead_turn_new_session(&task.id, &key).await;
        // 发起页选的思考档位（记成「这家智能体的下一个新会话」的一次性意图）：这次发起把它
        // 取走、按**这一次发起的临时键**转交给运行时（评审遗留第 1 条，照 `models_to_lock`
        // 的做法）：两个发起并发互不覆盖，起会话时按键取走，发起失败只清自己的键。发起页
        // 建完任务就卸载，它卸载时的撤除逻辑（撤「还没生效的选择」）赶在起会话之前的话，
        // 不取走就会被清掉。
        let thinking_level =
            crate::thinking_scope::take_for_spawn(&key, &task.dispatcher_agent_id, false);
        if let Some(level) = thinking_level.as_deref() {
            self.launcher.set_launch_thinking_level(&key, Some(level));
        }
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
                worktree_path: None,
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
                // 没发出去：交给运行时的那份档位没有会话来取了，按自己的临时键收回来
                // （只清自己的键，不影响并发的另一个发起；不然它会溜进之后随便哪个新会话）。
                if thinking_level.is_some() {
                    self.launcher.set_launch_thinking_level(&key, None);
                }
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
        // 主智能体上一轮没答完的那一轮还在跑的话（上一次调整方案超时留下的），按人这次的决定先停下。
        self.supersede_stale_plan_turn(&task.id).await;
        let id = task.id.clone();
        let landed = self
            .clone()
            .run_dispatch(id, DispatchJob::Replan(instruction.to_string()), None)
            .await;
        match &landed {
            // 方案成功落地：交回重试的轮数清零（v0.10.3 需求3 批次05）——下次再没成从头计。
            Ok(task) => self.clear_replan_retries(&task.id),
            Err(_) => {}
        }
        landed
    }
}
