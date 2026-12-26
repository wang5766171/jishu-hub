//! 主会话（分派者会话）的视图和轮次：它是不是哪个任务的主会话、人在里面说话的那一轮的发言权
//! （`begin_lead_turn` / `release_lead_turn`）、发给它的现状块（`lead_talk_block`）、方案轮的公告和
//! 采纳的方案、界面上看它用到的信息，以及不在册的会话上来了人的话时让停下的步骤接着跑
//! （`resume_step_on_user_message`）。`talk.rs` / `lead_view.rs` 负责拼内容和执行，这里只管运行态。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里
//! （`Runtime` 的 `lead_turns` / `lead_pending_messages`，`CommandCenterService` 上主会话的标记）。

use super::*;

impl CommandCenterService {
    /// 这个任务的主智能体用哪种方式交动作（调 `jishu_action` 工具 / 把动作块写在回复里）：按接入层的判定
    /// （能力位 + 随包扩展开没开，见 [`talk::lead_handoff`]），引擎不按身份认任何一家智能体。
    /// 给主智能体拼说明块的入口都按这个判定选措辞——在会话里发起任务的第一轮（`lifecycle::open_lead_conversation`）
    /// 走这里；人在分派者会话里说话（[`Self::lead_talk_block`]）要把判定带进读库的闭包，自己拼同一句。
    pub(in crate::command_center) fn lead_handoff(
        &self,
        task: &Task,
    ) -> crate::command_center::talk::LeadHandoff {
        let has_tool = self.lead_action_tool_probe();
        crate::command_center::talk::lead_handoff(task, &|agent_id: &str| has_tool(agent_id))
    }

    /// 界面接上一个跑到一半的分派者会话时问：这一轮是给人看的出方案轮次的话，给出「正在出方案」分隔线的
    /// 标题（`commands::command_center::command_center_plan_turn_title`，前端接流时自己把分隔线补上）。
    /// 事件门只在头一批事件过门时发一次这条分隔线（[`Self::take_plan_turn_announcement`]）；页面晚一步才
    /// 挂上来（真实会话号解析出来、前端轮询读到）就错过了——所以它得是一个接得上就问得到的状态，不是只发
    /// 一次的事件。只读内存。
    pub fn plan_turn_title(&self, session_key: &str) -> Option<&'static str> {
        // 身份（v0.10.3 需求30）：视图是出方案轮次才有标题；引擎已经超时、不再等的这一轮分隔线照实说
        // （v0.10.1 需求4 L3）。
        let identity = self.lead_turn_identity(session_key)?;
        if identity.view() != EngineTurnView::PlanVisible {
            return None;
        }
        if self.plan_turn_timed_out(session_key) {
            return identity.plan_timeout_title();
        }
        identity.plan_title()
    }

    /// 这个分派者会话上引擎问着的那一轮，是不是已经超时、引擎不再等了（那一轮还在跑）。只读内存。
    fn plan_turn_timed_out(&self, session_key: &str) -> bool {
        let rt = self.lock_rt();
        rt.canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .and_then(|t| rt.pending_dispatch.get(&t.task_id))
            .is_some_and(|pending| pending.timed_out)
    }

    /// 出方案的轮次头一批事件过门时调用（事件门）：返回要排在最前面发给界面的那条「正在出方案」
    /// 阶段分隔线（[`crate::command_center::talk::plan_turn_title`]），同一轮只给一次——标记跟着等回音的记录走，
    /// 那一轮结束记录就撤了，下一轮自然重新给。不是出方案的轮次、或者已经给过 → `None`。
    /// 必须立刻返回：只改内存。
    pub fn take_plan_turn_announcement(
        &self,
        session_key: &str,
    ) -> Option<crate::agent::normalized::NormalizedEvent> {
        let mut rt = self.lock_rt();
        let task_id = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .map(|t| t.task_id.clone())?;
        let pending = rt.pending_dispatch.get_mut(&task_id)?;
        // 是不是出方案的轮次、标题是什么：按身份认（等回音记录里的 kind → LeadIdentity）。
        let identity = crate::command_center::identity::LeadIdentity::engine(&pending.kind);
        if !identity.is_plan_turn() || pending.announced {
            return None;
        }
        let title = identity.plan_title()?;
        pending.announced = true;
        Some(crate::agent::normalized::NormalizedEvent::PhaseDivider {
            phase: crate::command_center::talk::PLAN_TURN_PHASE.to_string(),
            title: title.to_string(),
        })
    }

    /// 这个分派者会话的任务落过地的方案（`plan_adopted` 事件的 `data`，按先后）。读会话时据此把落了地
    /// 的方案换成方案卡片（`talk::project_lead_engine_turns`）。不是分派者会话 → 空。
    pub fn adopted_plans(&self, session_id: &str) -> Vec<serde_json::Value> {
        let Ok(Some(task)) = self.store.task_by_lead_session(session_id) else {
            return Vec::new();
        };
        let Ok(events) = self.store.list_events(&task.id, None) else {
            return Vec::new();
        };
        events
            .into_iter()
            .filter(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
            .filter_map(|event| event.data)
            .collect()
    }

    /// 某条分派者会话对应任务的往来记录（读会话时合成往来卡片用，`interaction_cards.rs`）。
    /// 不是分派者会话 → 空。
    pub fn interactions_for_lead_session(
        &self,
        session_id: &str,
    ) -> Vec<crate::command_center::interactions::Interaction> {
        let Ok(Some(task)) = self.store.task_by_lead_session(session_id) else {
            return Vec::new();
        };
        self.interactions_of_task(&task.id)
    }

    /// 某条会话是不是主智能体（分派者）的会话：档案库里打着标、任务是记着它的，或者这一刻
    /// 指挥台正追踪着它（真实会话号刚解析出来、标记还没落库）。读会话时据此把引擎问它的轮次藏起来。
    pub fn is_lead_session(&self, session_id: &str) -> bool {
        self.store
            .task_by_lead_session(session_id)
            .ok()
            .flatten()
            .is_some()
            || self.is_marked_lead_session(session_id)
    }

    /// 打了「主智能体会话」标记的会话号：档案库里记下的，
    /// 加上这一刻指挥台追踪着的主智能体会话——后者的标记要等事件异步落库，列表不能等它。
    /// 常规会话列表、标题栏的状态灯据此不列它们。执行者的会话不在里面。
    pub fn lead_session_ids(&self) -> std::collections::HashSet<String> {
        let mut ids = self.store.lead_session_ids().unwrap_or_default();
        for key in self.tracked_lead_session_keys() {
            ids.insert(key);
        }
        ids
    }

    /// 这条会话打没打标，或者正被追踪成主智能体的会话。
    pub fn is_marked_lead_session(&self, session_id: &str) -> bool {
        self.store
            .is_marked_lead_session(session_id)
            .unwrap_or(false)
            || self
                .tracked_lead_session_keys()
                .iter()
                .any(|key| key == session_id)
    }

    /// 一次性补标（见 [`Store::backfill_lead_marks_once`]）：`session_ids` 是主智能体工作目录里这一刻
    /// 已有的会话号。返回这次新打标的个数。
    pub fn backfill_lead_marks_once<I>(&self, session_ids: I, now: i64) -> Result<usize, String>
    where
        I: IntoIterator<Item = String>,
    {
        self.store.backfill_lead_marks_once(session_ids, now)
    }

    /// 此刻追踪着的、已经是真实会话号的主智能体会话号。
    fn tracked_lead_session_keys(&self) -> Vec<String> {
        self.lock_rt()
            .sessions
            .iter()
            .filter(|(key, tracked)| {
                tracked.role == Role::Dispatcher
                    && !crate::agent::command_config::is_transient_session_id(key)
            })
            .map(|(key, _)| key.clone())
            .collect()
    }

    /// 人要在分派者会话里说话（`send_message` 入口调用，v0.10.0 公司实测反馈轮装包后第二轮）：
    /// 等这个任务的发言权——引擎正请分派者出方案 / 复核 / 处置时排在后面——拿到后由引擎替这一轮
    /// 攥着，直到分派者答完（`Runtime::absorb`）或话没发出去（[`Self::release_lead_turn`]）。
    /// 发言权要攥整轮，不能只攥到「消息发出去」：分派者答人的那一轮里引擎若插进来问，引擎会把
    /// 人的回答当成自己要的结论，人的回答也在界面中途停掉（装包后第二轮补修）。
    /// 顺手登记追踪：这一轮的事件已经在路上，不登记的话引擎收不到「它答完了」、发言权还不回去。
    /// 不是分派者会话 → `None`。引擎自己发起的回合不走这里——它正拿着发言权。
    pub async fn begin_lead_turn(&self, session_id: &str) -> Option<LeadTurnStarted> {
        self.begin_lead_turn_inner(session_id, false).await
    }

    /// 同 [`Self::begin_lead_turn`]，但先拿一个「请主会话」的全局名额（v0.10.3 需求2 并入第 6 件）：
    /// 引擎代人送的送话（完成汇报 / 停下转告 / 排队话冲队列，接入层的 `deliver_queued_lead_message`）
    /// 走这里——名额跟发言权一起攥到主智能体答完（拴在 [`LeadTurn`] 上，收场 / 释放时随 Drop 归还）。
    /// 人自己打字不走这里（不拿名额）：人的动作不该被后台任务堵着。
    pub async fn begin_lead_turn_gated(&self, session_id: &str) -> Option<LeadTurnStarted> {
        self.begin_lead_turn_inner(session_id, true).await
    }

    async fn begin_lead_turn_inner(
        &self,
        session_id: &str,
        gated: bool,
    ) -> Option<LeadTurnStarted> {
        let (task_id, block) = self.lead_talk_block(session_id).await?;
        // 处置编排预拿的复用（v0.10.3 集中测试 P-1 修复）：relay_stop_report_before_handle 已替
        // 这次送话把发言权拿到手（排在锁队列最前面，见 completion.rs）——这里直接复用那份攢着的
        // 锁与名额，只把任务号与现状块交出去。重新拿锁会把 rt.lead_turns 里的 LeadTurn 覆盖丢掉，
        // 锁随它的 Drop 释放，编排的先后就乱了。
        if gated && self.lock_rt().lead_turns_preclaimed.remove(&task_id) {
            return Some(LeadTurnStarted { task_id, block });
        }
        // 顺序与引擎的问一致：先拿这个任务的锁、再拿全局名额（两边都是 lock → slot，
        // 没有人持名额等锁，不会成环）。任务是这一刻才从会话号认出来的，所以名额只能在这里拿、
        // 不能提到调用方。
        let permit = self.dispatcher_lock(&task_id).lock_owned().await;
        let lead_slot = if gated {
            Some(self.acquire_lead_slot(&task_id, "送话").await)
        } else {
            None
        };
        self.track(session_id, &task_id, None, Role::Dispatcher, true);
        // 新的一轮从零开始：上一轮要是留下过经工具交来的动作（没走到回合结束），不带到这一轮。
        // （`plan_landed` 不清：任务有了方案就不再接 plan，见 `record_lead_tool_action`。）
        {
            let mut rt = self.lock_rt();
            let key = rt.canonical_key(session_id);
            if let Some(tracked) = key.as_deref().and_then(|key| rt.sessions.get_mut(key)) {
                tracked.clear_tool_actions();
            }
        }
        self.lock_rt()
            .lead_turns
            .insert(task_id.clone(), LeadTurn { permit, lead_slot });
        Some(LeadTurnStarted { task_id, block })
    }

    /// 在会话里发起任务的第一句（v0.10.0 装包后第七轮反馈第 1 条）：和人在分派者会话里说话同样对待——
    /// 先登记追踪（新会话用临时键），并攥着这个任务的发言权直到主智能体答完。
    /// 这条路也先拿一个全局名额（v0.10.3 需求2 并入第 6 件）：一次起一批任务时不再几十个引擎
    /// 同时起，满了排队依次发起；名额同样拴在 [`LeadTurn`] 上、答完随 Drop 归还。
    pub(in crate::command_center) async fn begin_lead_turn_new_session(
        &self,
        task_id: &str,
        pending_key: &str,
    ) {
        // 顺序同上：先锁、后名额（lock → slot，不成环）。
        let permit = self.dispatcher_lock(task_id).lock_owned().await;
        let lead_slot = Some(self.acquire_lead_slot(task_id, "发起").await);
        self.track(pending_key, task_id, None, Role::Dispatcher, false);
        self.lock_rt()
            .lead_turns
            .insert(task_id.to_string(), LeadTurn { permit, lead_slot });
    }

    /// 人的那一轮没发出去：把这个任务的发言权还回去。
    pub fn release_lead_turn(&self, task_id: &str) {
        self.lock_rt().lead_turns.remove(task_id);
    }

    /// 人往分派者会话里发话：要附在消息后面的说明块（不是分派者会话 → `None`）。
    /// v0.10.2 需求15 批次02 起，块里带【自你上次看过以后】（02 的 14.1）：拼之前取截点
    /// （`lead_seen_at` 推到现在），同一轮里后面的拼装不会再把这段带上。
    pub async fn lead_talk_block(&self, session_id: &str) -> Option<(String, String)> {
        let wanted = session_id.to_string();
        let has_tool = self.lead_action_tool_probe();
        let now = self.now();
        self.db(move |s| -> Result<Option<(String, String)>, String> {
            let Some(task) = s.task_by_lead_session(&wanted)? else {
                return Ok(None);
            };
            let steps = s.list_steps(&task.id)?;
            let handoff = crate::command_center::talk::lead_handoff(&task, &|agent_id: &str| {
                has_tool(agent_id)
            });
            // 出方案要用的材料（v0.10.1 第三段 1）：任务还没有方案时说明块里要带上考卷上的那几样。
            let context = s.load_task_context(&task.id)?;
            let used: Vec<String> = steps.iter().map(|s| s.project_path.clone()).collect();
            // 【执行者推荐】的取料（v0.10.3 需求1）：台账按任务范围读（走查 B6：别的任务的
            // 历史不进来、也不整表读）。
            let tags = s.list_agent_tags()?;
            let (scope_agents, scope_roles) =
                crate::command_center::agent_dataset::task_record_scope(&task, &steps, &tags);
            let records = s.list_dispatch_records_for(&scope_agents, &scope_roles)?;
            let plan_materials = crate::command_center::talk::PlanMaterials::of_task(
                &task, &context, &used, &records, &tags,
            );
            // 附加段：那一段 + 第三方主会话每步的两行动态（同一套时间线）。读不成（档案库这一刻
            // 写不了）就当没有——说明块本身照常给，人说话不该被这段挡住。
            let extras = (|| -> Result<crate::command_center::lead_view::LeadExtras, String> {
                let since = s.take_lead_seen_at(&task.id, now)?;
                let events = s.list_events(&task.id, None)?;
                Ok(crate::command_center::lead_view::lead_extras_of(
                    &steps,
                    &events,
                    since,
                    now,
                    handoff == crate::command_center::talk::LeadHandoff::Text,
                ))
            })()
            .unwrap_or_default();
            Ok(Some((
                task.id.clone(),
                crate::command_center::talk::talk_context_block_with(
                    &task,
                    &steps,
                    handoff,
                    &plan_materials,
                    &extras,
                ),
            )))
        })
        .await
        .ok()
        .flatten()
    }

    /// 考卷要带的【自你上次看过以后】（02 的 14.1）：取截点（`lead_seen_at` 推到现在）、
    /// 按时间线挑、拼成段。调用方一轮（含考卷重试）只取一次——同一次轮次里的后续拼装不要
    /// 把自己刚写的当成「上次」。
    pub(in crate::command_center) async fn since_seen_of(&self, task_id: &str) -> String {
        let now = self.now();
        let wanted = task_id.to_string();
        let picked = self
            .db(move |s| {
                let since = s.take_lead_seen_at(&wanted, now)?;
                let events = s.list_events(&wanted, None)?;
                Ok(crate::command_center::lead_view::since_seen_lines(
                    &events, since, now,
                ))
            })
            .await
            .unwrap_or_default();
        crate::command_center::lead_view::since_seen_segment(&picked)
    }

    /// 分派者会话在哪儿（右栏「会话」页签打开它用）。顺带把这条会话登记进追踪：重启后追踪是空的，
    /// 不登记的话人在里面说话，引擎收不到「它答完了」。
    pub fn lead_session_info(
        &self,
        task_id: &str,
    ) -> Result<crate::command_center::talk::LeadSessionInfo, String> {
        let task = self.store.get_task(task_id)?;
        // 档案里没有（这一列以前不写）、但内存里追踪着真实会话号：用内存里的。
        let session_id = task
            .dispatcher_session_id
            .clone()
            .filter(|s| !s.is_empty() && !crate::agent::command_config::is_transient_session_id(s))
            .or_else(|| {
                self.dispatcher_session(&task.id)
                    .filter(|s| !crate::agent::command_config::is_transient_session_id(s))
            });
        if let Some(session_id) = &session_id {
            if !self.is_tracked(session_id) {
                self.track(session_id, &task.id, None, Role::Dispatcher, true);
            }
        }
        let workspace = self.lead_workspace();
        Ok(crate::command_center::talk::LeadSessionInfo {
            task_id: task.id,
            session_id,
            project_path: workspace.project_path,
            project_encoded: workspace.project_encoded,
            agent_id: task.dispatcher_agent_id,
        })
    }

    /// 分派者会话所在的目录（v0.10.0 需求2 装包后第八轮反馈第 3 条：发起页就是常规会话页的输入框，
    /// 常规会话页要有目录才画——任务还没建时界面从这里拿，和 `lead_session_info` 给的是同一处）。
    pub fn lead_workspace(&self) -> crate::command_center::talk::LeadWorkspace {
        let project_path = self.dispatcher_cwd.to_string_lossy().into_owned();
        let project_encoded = crate::project::encode_project_path(&project_path);
        crate::command_center::talk::LeadWorkspace {
            project_path,
            project_encoded,
        }
    }

    /// 这条会话是任务的主会话时，它注入记忆该看哪些项目——记忆集合（v0.10.3 需求12 批次02 反馈开了头，
    /// 批次03 扩成集合）：主会话跑在分派者目录里，按那个目录取记忆三层全空、从未被注入过——改取任务
    /// 涉及的项目：范围所选 ∪ 步骤所在（口径在 [`crate::command_center::talk::lead_memory_projects`]，
    /// 每次现算：方案落地 / 调整方案后步骤变了，下一句就对得上）。
    ///
    /// 任务号从**身份**来（v0.10.3 需求30）：[`Self::lead_session_identity`] 先问运行态追踪（引擎预分配的临时键、
    /// 解析出的真实号都认；分派者），重启后运行态是空的再退到档案 `dispatcher_session_id`。不是主会话 /
    /// 指挥台没起来 → 空，调用方照旧按会话自己的目录。发送本体在分派者目录的会话上问一次
    /// （`chat::send_turn`），普通会话不进来。
    pub async fn lead_memory_projects_for(&self, session_key: &str) -> Vec<String> {
        let Some(task_id) = self
            .lead_session_identity(session_key)
            .await
            .and_then(|identity| identity.task_id)
        else {
            // 分支决策：不是任何任务的主会话——照旧按会话目录（分派者目录里也可能有
            // 不带任务的会话）。这条是每句话都走的常态路径，不打日志（走查 B5：逐条
            // 刷屏）；判定本身对非任务会话只有一次运行态内存查找加一次按列查询，无写入、
            // 无追踪记录。
            return Vec::new();
        };
        let wanted = task_id.clone();
        let found = self
            .db(move |s| {
                let Some((task, steps)) = s.get_task_with_steps(&wanted)? else {
                    return Ok(Vec::new());
                };
                let step_projects: Vec<String> =
                    steps.iter().map(|step| step.project_path.clone()).collect();
                Ok(crate::command_center::talk::lead_memory_projects(
                    &task.project_scope,
                    &step_projects,
                ))
            })
            .await;
        match found {
            Ok(set) => {
                // 关键数据：主会话的记忆集合有几个项目（哪一笔带哪几个由注入判定定，记在注入记录上）。
                if set.is_empty() {
                    // 分支决策：任务没有可取记忆的项目——照旧按分派者目录（什么都不带）。
                    log::info!(
                        "[command-center] 主会话 {session_key} 无记忆项目（任务 {task_id}）"
                    );
                } else {
                    log::info!(
                        "[command-center] 主会话 {session_key} 记忆集 {} 项（任务 {task_id}）",
                        set.len()
                    );
                }
                set
            }
            Err(e) => {
                log::warn!("[command-center] 读任务 {task_id} 失败：{e}");
                Vec::new()
            }
        }
    }

    /// 这条会话的**会话级身份**（v0.10.3 需求30）：是哪个任务的主会话。运行态里有就用轮次级身份
    /// （[`Self::lead_turn_identity`]：引擎正问着的那一轮带着 kind / 请求号；没有就是「人在说话」）；
    /// 重启后运行态是空的，退到档案 `dispatcher_session_id`——那时只有任务号。不是主会话 → `None`。
    pub async fn lead_session_identity(
        &self,
        session_key: &str,
    ) -> Option<crate::command_center::identity::LeadIdentity> {
        let key = session_key.trim();
        if key.is_empty() {
            return None;
        }
        if let Some(identity) = self.lead_turn_identity(key) {
            return Some(identity);
        }
        self.db({
            let key = key.to_string();
            move |s| {
                s.task_by_lead_session(&key)
                    .map(|task| task.map(|task| task.id))
            }
        })
        .await
        .ok()
        .flatten()
        .map(|task_id| crate::command_center::identity::LeadIdentity::talk(&task_id, None))
    }

    /// 人在某个步骤的会话里发了话（会话页的输入框），而这一步已经停下——已打断 / 失败 /
    /// 受阻：这一步继续执行。等同人在指挥台点了「推进」，只是话是人在会话页说的，引擎
    /// 不再另发；这一轮结束时照常复核。
    ///
    /// v0.10.0 公司实测反馈第 9 条的另一半：运行时在进程被关停时会给回合收场（步骤转
    /// 「已打断」），人在步骤会话里编辑重发、点停止后再发一句，都从这里接回来。
    ///
    /// 先登记追踪再落库：这一轮的事件已经在路上（人发消息在先），登记晚了会漏掉它的结束。
    /// 步骤此刻不是「已停下」的（巡检到它之前人已经点了重试、或任务已取消）就什么都不做。
    pub(in crate::command_center) async fn resume_step_on_user_message(
        self: &Arc<Self>,
        key: String,
    ) -> Result<(), String> {
        let found = self
            .db({
                let key = key.clone();
                move |s| {
                    let Some(step) = s.find_step_by_session(&key)? else {
                        return Ok(None);
                    };
                    let task = s.get_task(&step.task_id)?;
                    Ok(Some((step, task)))
                }
            })
            .await?;
        let Some((step, task)) = found else {
            return Ok(());
        };
        let resumable = matches!(
            step.status,
            StepStatus::Interrupted | StepStatus::Failed | StepStatus::Blocked
        ) && task.status != TaskStatus::Cancelled;
        if !resumable {
            return Ok(());
        }
        self.track(&key, &step.task_id, Some(&step.id), Role::Executor, true);
        let now = self.now();
        let mut next = step.clone();
        next.status = StepStatus::Running;
        next.attention = Attention::None;
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.lease_token = Some(engine::new_token());
        next.lease_at = Some(now);
        next.started_at = step.started_at.or(Some(now));
        next.last_progress_at = Some(now);
        next.error = None;
        next.finished_at = None;
        next.updated_at = now;
        let event = engine::step_event(
            &next,
            "step_resumed",
            format!("你在{}的会话里发了消息，这一步继续执行", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await
    }

    /// 把中止送给一个会话的当前回合（尽力而为，失败只记录）。引擎只在人要求
    /// 打断时调它：S5 的「回合还没开始就点了打断」由巡检在回合一有动静时转到这里。
    pub(in crate::command_center) async fn abort_turn(self: Arc<Self>, key: String) {
        if let Err(e) = self.launcher.abort(key.clone()).await {
            self.record_error(format!("中止会话 {key} 失败：{e}"));
        }
    }
}
