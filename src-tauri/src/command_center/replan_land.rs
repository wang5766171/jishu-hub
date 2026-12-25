//! 方案落地：对话里交上来的首份方案与调整方案（改写）的落库与收场副作用。
//!
//! v0.10.3 收口合入时拆出来：需求3 批次05（调整失败交回重试）与批次06（落地认完整 id、
//! 影响面确认、在跑默认续跑）先后都把代码长在 `dispatch.rs`，合到同一条集成分支上把它顶过了
//! 千行上限（需求4 L5，`module-size.test.ts`）。只搬位置、不改逻辑：`land_handed_plan`（首份
//! 方案落地，`talk.rs` 工具调用与回复动作块同一条路）与 `apply_replan`(改写方案落地，
//! `run_dispatch` 校验通过后调) 从那边原样迁来；出方案的重试循环、校验与确认门仍分别在
//! `dispatch.rs` 与 `replan_gate.rs`。

use super::engine::step_event;
use super::model::*;
use super::plan_build::{replan_landing, ReplanLanding};
use super::prompts::PlannedStep;
use super::step_agent::agent_name_with;
use super::{prompts, CommandCenterService};

impl CommandCenterService {
    /// 对话里交上来的方案落地（工具调用当场校验落地、回复文字里的动作块，同一条路；
    /// v0.10.1「出方案改成一段」第一段抽出来的「落地」段）：任务此刻还没有方案才接
    /// （被取消 / 删除、或已经有方案的，原因原样返回，不写时间线、不改任务），校验、
    /// 把方案用到的清单外目录登记成项目、连记录一起落库。记录里带 `handed`（怎么交来的：
    /// 工具调用的号，或「文字」）——读会话时靠它认出卡片画在哪条消息后面（第二段做）。
    /// **不拿「发言权」**：人在和主智能体说话的这一轮正攥着它（`lead_turns`），落地再去
    /// 拿就是死锁（工具等落地、落地等这一轮结束、这一轮又在等工具返回）。
    /// 返回落库后的任务和步数。
    pub(super) async fn land_handed_plan(
        &self,
        task_id: &str,
        doc: &prompts::PlanDoc,
        acceptance: Option<String>,
        handed: serde_json::Value,
    ) -> Result<(Task, usize), String> {
        let wanted = task_id.to_string();
        let found = self
            .db(move |s| {
                let Some((task, steps)) = s.get_task_with_steps(&wanted)? else {
                    return Ok(None);
                };
                let context = s.load_task_context(&wanted)?;
                Ok(Some((task, steps, context)))
            })
            .await?;
        let Some((task, steps, context)) = found else {
            return Err("任务已经被删除，方案没有交上".to_string());
        };
        // 任务此刻还没有方案才接：对话里交方案时任务是 Pending（还没有方案），不是 Dispatching。
        // 这几分钟里被取消 / 删除了的，也不落（比较后再写的那道关在这里先说清楚，事务里再把住）。
        if task.status == TaskStatus::Cancelled {
            return Err("任务已经取消，方案没有交上".to_string());
        }
        if task.status != TaskStatus::Pending || !steps.is_empty() {
            return Err("这个任务已经有方案了，这次没有交上；要调整请交 replan".to_string());
        }
        // 校验：清单用任务清单里原有的那份起头（清单外的目录先在内存清单上认它）。
        let listed: Vec<KnownProject> =
            prompts::projects_in_scope(&context.known_projects, &task.project_scope)
                .into_iter()
                .cloned()
                .collect();
        let mut projects = listed.clone();
        let validated = self
            .admit_and_validate_plan(&task, doc, &steps, &mut projects, &context.known_agents)
            .await?;
        let steps_count = validated.len();
        // 方案用到的、清单外的目录这时才真正登记成项目；登记不成这一版不落地（原因原样回给调用方）。
        self.register_new_projects(&task, doc, &listed).await?;
        // 记录随方案在同一个事务里落地（run_dispatch 同款）：带 handed，读会话时认卡片的位置。
        let record = serde_json::json!({
            "plan": doc,
            "batch_no": 1,
            "reason": serde_json::Value::Null,
            "adjusted": false,
            "handed": handed,
        });
        let mut next = task;
        // 验收标准 = 动作里带来的；没带就保持任务上原来的。
        next.acceptance = acceptance
            .filter(|a| !a.trim().is_empty())
            .or(next.acceptance);
        let landed = self
            .apply_initial_plan(
                next,
                &validated,
                Some(doc),
                Some(&record),
                &[TaskStatus::Pending],
            )
            .await?;
        Ok((landed, steps_count))
    }

    /// 改写方案落地。取最简单且一致的一条规则：
    /// - **已完成的步骤保持不变**；
    /// - **还没开始的步骤**（排队中 / 就绪）被新方案整体替换：新方案里沿用原
    ///   id 的，内容按新方案改写；没再出现的，删除；新 id，新增；
    /// - **正在执行 / 已打断 / 失败 / 受阻的步骤**：逐步对比（v0.10.3 需求3）——内容
    ///   没变的原样保留继续跑（换了 id 也按内容认得出）；在跑且内容变了的停下重来；受阻 /
    ///   停住仍在方案里的重派回排队中；不再需要的标记为跳过。除非新方案里不再有
    ///   （rules 与考卷同一套，见 `plan_build::merge_replan`）。
    ///   它的 id——那就标记为跳过（执行中的先中止，名下未完结的请求作废）；
    /// - 旧步骤的位置不动，新步骤接在现有最大序号后面（留下的旧步骤在前）；依赖
    ///   按 id 对应。
    ///
    /// 只动**最新批次**（任务批次）：前面批次的步骤不参与合并、不会被删或标跳过；任务的全部步骤
    /// 只用来保证新步骤的 id 与序号不和任何批次撞。
    ///
    /// 「还没开始」「已完成」都按步骤**落地这一刻**的状态算，不按出方案之前的那份快照（v0.10.1 需求4
    /// 评审修复，D-P2-15）：并方案的整个计算放在落地的那个事务里、对着此刻的步骤行做
    /// （[`plan_build::replan_landing`]、`Store::apply_replan`）。出方案那几分钟里人在面板上改过的执行者、
    /// 刚起跑的步骤，都以库里此刻的为准。
    pub(super) async fn apply_replan(
        &self,
        task: Task,
        plan: &[PlannedStep],
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let task_id = task.id.clone();
        // 用户这次的要求就是「不满意的地方」：换执行者重做的那一笔带着它。
        let reason = record
            .and_then(|value| value.get("reason"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        // 换执行者重做的步骤：方案落库到交接登记完之间不让巡检推进（否则这一步可能带着一个没登记交接的
        // 临时键就起跑了，v0.10.1 需求6）。巡检撞上这把锁会直接跳过这一轮，不会卡住。并出来的结果里有没有
        // 重做的要到事务里才知道，所以方案里只要有标 redo 的就先把巡检拦住。
        let _hold_tick = if plan.iter().any(|p| p.redo) {
            Some(self.tick_lock.lock().await)
        } else {
            None
        };
        let labels = self.agent_label_probe();
        let owned = plan.to_vec();
        let record = record.cloned();
        let landed = self
            .db(move |s| {
                s.apply_replan(&task.id, |steps| {
                    replan_landing(&task, steps, &owned, record.as_ref(), now, &|id| {
                        agent_name_with(&*labels, id)
                    })
                })
            })
            .await?;
        // 比较后再写（D1）：任务被取消 / 删除了，新方案作废——不中止任何回合。
        let Some((landing, written)) = landed else {
            return Err(self.landing_refused(&task_id, "新方案").await);
        };
        let ReplanLanding {
            stored: next,
            redone,
            overwritten,
            skipped_running,
            abort_running,
            skipped_ids,
            dispatch_records,
            ..
        } = landing;
        // 新方案落地 = 任务又动起来了：从「已清过树」的名单里拿出去（多批任务每批收场都要清一遍）。
        self.rearm_worktree_sweep(&next.id);
        self.emit_all(&written);
        // 数据集记账（v0.10.3 需求1）：新插入写了执行者的步骤、调整里换了执行者的步骤。
        if !dispatch_records.is_empty() {
            let at = now;
            let task_id_for_log = next.id.clone();
            let count = dispatch_records.len();
            match self
                .db(move |s| s.insert_dispatch_records(&dispatch_records, at))
                .await
            {
                Ok(()) => log::info!(
                    "[command-center] agent_dataset: 调整方案记了 {count} 笔分派（任务 {task_id_for_log}）"
                ),
                Err(e) => log::warn!(
                    "[command-center] agent_dataset: 调整方案的台账没写上（{task_id_for_log}）：{e}"
                ),
            }
        }
        // 上一轮留下的请求作废、排定的重试清掉；再在步骤会话上切段，把上一位执行者的记录交给新的执行者
        // （`handoff.rs`）。用户这次的要求就是「不满意的地方」。
        for (before, _) in &redone {
            self.retire_step(&before.id, "这一步换执行者重做，请求作废", now, false)
                .await;
        }
        if !redone.is_empty() {
            self.register_redo_handoffs(&next, &redone, &reason).await;
        }
        drop(_hold_tick);
        // 先落盘再起副作用：新方案不再保留的、标了 restart 的在跑步骤，现在才中止
        //（前者标跳过，后者带新内容回排队中重派）。被新方案丢弃的在跑步骤（2026-12-26 批次06 反馈）：
        // 追踪留到那一轮收场（照 `interrupt_step` 的样子：这一轮还活着的 `hands_off`，不再当场撕——
        // 以前撕了追踪，中止的收场落不到引擎手里，人看到的是一句没有来由的「被系统中止：原因没有报上来」），
        // 并**每一步各写一条**明确的「已停掉」回执——发起方写时间线。
        for step_id in skipped_running.iter().chain(abort_running.iter()) {
            if let Some(key) = self.tracked_key_for_step(step_id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        let skipped_running_rows: Vec<&Step> = skipped_running
            .iter()
            .filter_map(|id| overwritten.iter().find(|row| &row.id == id))
            .collect();
        for step in skipped_running_rows {
            let event = step_event(
                step,
                "step_interrupted",
                format!(
                    "{}正在执行，新方案不再包含它：已停掉（已有产出保留）",
                    step.label()
                ),
                now,
            );
            self.push_event(event).await?;
            let keep_session = self
                .tracked_key_for_step(&step.id)
                .is_some_and(|key| self.turn_active(&key));
            if keep_session {
                self.mark_hands_off(&step.id);
            }
            self.retire_step(
                &step.id,
                "新方案不再包含这一步，请求作废",
                now,
                keep_session,
            )
            .await;
        }
        let skipped_ids: Vec<String> = skipped_ids
            .into_iter()
            .filter(|id| !skipped_running.iter().any(|stopped| stopped == id))
            .collect();
        for step_id in &skipped_ids {
            self.retire_step(step_id, "新方案不再包含这一步，请求作废", now, false)
                .await;
        }
        Ok(next)
    }
}
