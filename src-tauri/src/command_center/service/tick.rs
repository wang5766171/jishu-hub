//! 巡检的内部步骤：恢复的本体（`recover_now`，应用重启后把还在执行的步骤标「已打断」、记下这次运行
//! 的起点）、一轮巡检里做的事（`tick_inner`）、把事件门留下的落盘工作做掉（`flush_work`）、任务收场
//! 以后清工作树（`sweep_settled_worktrees`）。入口 `start` / `recover` / `tick` 在 `service.rs`。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里
//! （`Runtime` 的 `work` / `resumed_at` / `swept_worktree_tasks`）。

use super::*;

impl CommandCenterService {
    /// 恢复的本体（[`Self::recover`] 已经登记过实例、确认过档案没被占）。
    ///
    /// 应用启动以后任务指挥台不自动执行任何事、不自动去问主会话（v0.10.2 需求15 批次13）：还在
    /// 执行的步骤标「已打断」等人处理（`recover.rs`）；这次运行接管档案的时刻记进 `resumed_at`，
    /// 完成汇报、停住说明只对这之后发生的事发起（见 `tick_inner`）。
    pub(super) async fn recover_now(self: &std::sync::Arc<Self>) -> Result<(), String> {
        let now = self.now();
        self.lock_rt().resumed_at = now;
        // 一个步骤一个执行者（v0.10.2 需求16）：租约还属于别的**活**实例的步骤不动——那边的进程
        // 还在管它，这边标打断就是第二个执行者。没归属的、归属已经不在了的照旧（B16-只有一个实例时照旧）。
        let me = self.instance_id.clone();
        let live_others: HashSet<String> = self
            .db(move |s| s.list_instances())
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|id| id != &me)
            .collect();
        let interrupted = self
            .db(move |s| recover_in_store(s, now, &live_others))
            .await?;
        if !interrupted.is_empty() {
            log::info!(
                "[startup] 任务指挥台恢复：{} 个执行中的步骤被重启打断，已标「停住」等人处理",
                interrupted.len()
            );
        }
        Ok(())
    }

    pub(super) async fn tick_inner(self: &Arc<Self>) -> Result<(), String> {
        // 0. 删除审计落时间线（v0.10.3 需求32）：观察者只往队列里放，这里在运行时里写事件。
        for record in self.take_safe_delete_records() {
            self.record_safe_delete(record).await;
        }
        // 1. 事件门留下的落盘工作（会话号解析）。
        self.flush_work().await?;
        // 2. 上次没能处理完的请求（分派者没答复 / 答复没送达）再试一次。放在
        //    接管新请求之前：这一轮刚到的请求不会在同一轮里就被重试。
        self.retry_stalled_requests().await?;
        // 3. 刚接管的执行者请求：入库并按档位路由。
        self.ingest_requests().await?;
        // 4. 取全还没到终态的步骤（连同它们任务的全部步骤，依赖要看）。
        let live = self.db(move |s| s.list_all_nonterminal_steps()).await?;
        let live_ids: HashSet<String> = live.iter().map(|s| s.id.clone()).collect();
        self.sweep_finished_sessions(&live_ids);
        let mut task_ids: Vec<String> = Vec::new();
        for step in &live {
            if !task_ids.contains(&step.task_id) {
                task_ids.push(step.task_id.clone());
            }
        }
        let open: HashSet<String> = self
            .db(|s| s.list_open_requests(None))
            .await?
            .into_iter()
            .filter_map(|r| r.step_id)
            .collect();

        // 巡检不推进的任务：方案还没被人确认的（R1）和被应用重启打断、人还没处理的（批次13）。
        // 前者看的是任务上记的「方案确认过没有」，不只看状态——调整方案会把任务改成「分派中」，
        // 那几分钟里方案照样没确认（2026-12-10 真机回归 CQ-11：只看状态时旧方案的第 1 步在这期间
        // 就被开跑了）。后者：应用启动以后不自动执行任何事，那一步等人点了推进 / 重试 / 跳过 / 暂缓，
        // 同任务里没开跑的步骤才接着派。
        let held: HashSet<String> = self
            .db(move |s| {
                let mut ids = s.unconfirmed_plan_task_ids()?;
                for id in s.restart_interrupted_task_ids()? {
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                Ok(ids)
            })
            .await?
            .into_iter()
            .collect();
        let all = self.db(move |s| s.list_steps_of_tasks(&task_ids)).await?;
        // 收场的任务收拾工作树（v0.10.2 需求16，02 第 2.2 节）：已合并、干净的删掉；脏的 / 没合并的
        // 留着并在时间线里写明。一个任务一次应用生命周期只收拾一遍，后台做。放在「没有在跑的
        // 步骤就到此为止」的早退**之前**——任务收场了往往正是什么都不在跑的时候。
        self.sweep_settled_worktrees().await;
        // 任务首次完成时请主会话汇报（v0.10.2 需求15 批次08，02 的 25 节）：同样要在早退之前——
        // 任务完成的那一刻往往什么都不在跑，`all.is_empty()` 的早退就轮不到它了。候选一般没有，
        // 只是一次小查询。只汇报这次运行里完成的任务（批次13）。
        self.check_completion_reports().await;
        // 任务停下等人时请主会话在对话里说明情况（批次08 第 4 件，用户截图反馈：停住浮条不再
        // 飘在胶囊上方，改由主会话在对话里反馈）：同一个停住事件按时间线去重只问一次；只对这次
        // 运行里新停下的发起（批次13）。
        self.check_stop_reports().await;
        if all.is_empty() {
            return Ok(());
        }
        // 设置每次巡检现读（插件中心里改了，下一轮就生效）。放在上面那句之后：没有在跑的
        // 步骤就不读配置文件。
        let settings = self.settings();
        // 「打断并继续」的宽限期到了还没收场的，先按已收场处理（下面的纯计算才会看到它）。
        self.expire_interrupts(self.now());
        // 别的活实例（一个步骤一个执行者）：租约还归它们管的步骤不推进。正常只有一个实例，
        // 这张表是空的；档案被整个占着时 [`Self::start`] 的循环根本不会走到这里。
        let me = self.instance_id.clone();
        let live_others: HashSet<String> = self
            .db(move |s| s.list_instances())
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|id| id != &me)
            .collect();
        // 5. 纯计算：回合结束、看护、依赖、租约。
        let infos = self.tracker_snapshot();
        let plan = engine::plan_tick(
            &all,
            &settings,
            &infos,
            &open,
            &held,
            &self.instance_id,
            &live_others,
            self.now(),
        );
        // 6. 先落盘，再起副作用：落盘失败就什么都不做，下一轮重来。
        let events = self
            .db(move |s| {
                s.apply_step_batch(&plan.updates, &plan.progress, &plan.events, &plan.stops)
            })
            .await?;
        for ev in &events {
            self.emit_event(ev);
        }
        // 7. 副作用：领取了租约的步骤去拉起执行者；回合结束的去复核。
        let leases = plan.leases.clone();
        for (step_id, lease) in leases {
            self.spawn_job(self.clone().run_step(step_id, Some(lease), false));
        }
        for job in plan.turn_ends {
            self.mark_end_handled(&job.step_id);
            let step_id = job.step_id.clone();
            let lease = job.lease.clone();
            let outcome = job.outcome.clone();
            self.spawn_job(self.clone().handle_turn_end(step_id, lease, outcome));
        }
        // 8. 出了状况的步骤（被标疑似卡住 / 下游被挡）：请分派者处置（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）。
        for (step_id, trigger) in plan.handles {
            self.spawn_job(self.clone().auto_handle(step_id, trigger));
        }
        Ok(())
    }

    /// 收场的任务收拾工作树（`tick_inner` 每轮调；活儿在 [`step_worktree::sweep_task_worktrees`]）。
    async fn sweep_settled_worktrees(self: &Arc<Self>) {
        let settled = self
            .db(move |s| s.settled_tasks_with_step_worktrees())
            .await
            .unwrap_or_default();
        let fresh: Vec<String> = {
            let mut rt = self.lock_rt();
            settled
                .into_iter()
                .filter(|id| rt.swept_worktree_tasks.insert(id.clone()))
                .collect()
        };
        for task_id in fresh {
            let me = self.clone();
            self.spawn_job(async move {
                crate::command_center::step_worktree::sweep_task_worktrees(
                    &me,
                    &task_id,
                    None,
                    "任务已收场",
                )
                .await;
            });
        }
    }

    /// 任务又动起来了（新一批方案落地 / 追加、插入步骤）：把它从「这一轮应用里已经清过树」的
    /// 名单里拿出去——设计是「任务完成、安排下一批时清理」，一个任务跑几批就得清几遍；不拿
    /// 出去的话，第一批收场清过一次、记下了，第二批收场就不再清（只增不减的集合，评审查出）。
    /// 在方案 / 步骤**落地成功之后**调（落不了地任务没动，名单不动）。
    pub(in crate::command_center) fn rearm_worktree_sweep(&self, task_id: &str) {
        self.lock_rt().swept_worktree_tasks.remove(task_id);
    }

    /// 把事件门留下的落盘工作做掉。
    async fn flush_work(self: &Arc<Self>) -> Result<(), String> {
        let batch: Vec<Work> = {
            let mut rt = self.lock_rt();
            rt.work.drain(..).collect()
        };
        if batch.is_empty() {
            return Ok(());
        }
        let mut aliases = Vec::new();
        let mut aborts = Vec::new();
        let mut user_messages = Vec::new();
        let mut lead_replies = Vec::new();
        for work in batch {
            match work {
                Work::PersistAlias {
                    key,
                    task_id,
                    step_id,
                } => aliases.push((key, task_id, step_id)),
                Work::AbortTurn { key } => aborts.push(key),
                Work::UserMessageOnUntracked { key } => user_messages.push(key),
                Work::LeadReplied {
                    task_id,
                    reply,
                    tool_actions,
                } => lead_replies.push((task_id, reply, tool_actions)),
            }
        }
        if !aliases.is_empty() {
            // 落了库的（任务号）：先落库、后通知——界面收到通知去重读时，会话号已经读得到。
            let changed = self
                .db(move |s| {
                    let mut changed = Vec::new();
                    for (key, task_id, step_id) in aliases {
                        match step_id {
                            Some(step_id) => {
                                if s.set_step_session(&step_id, &key).unwrap_or(false) {
                                    changed.push(task_id);
                                }
                            }
                            // 只动会话号这一列（D1）：这是从事件异步落盘的，整行覆盖会把
                            // 这期间的状态变化（取消）写回去。
                            None => {
                                if s.set_task_dispatcher_session(&task_id, &key)
                                    .unwrap_or(false)
                                {
                                    changed.push(task_id);
                                }
                            }
                        }
                    }
                    Ok(changed)
                })
                .await?;
            // 一轮里同一个任务落了几个会话号（几个步骤同时解析出来）只通知一次。
            let mut told = HashSet::new();
            for task_id in &changed {
                if told.insert(task_id.as_str()) {
                    self.task_changed(task_id);
                }
            }
        }
        for key in aborts {
            self.mark_abort_requested(&key);
            self.spawn_job(self.clone().abort_turn(key));
        }
        for key in user_messages {
            // 一条消息处理失败不拖累后面的（记下来，巡检照常走完）。
            if let Err(e) = self.resume_step_on_user_message(key).await {
                self.record_error(format!("处理会话里的新消息失败：{e}"));
            }
        }
        for (task_id, reply, tool_actions) in lead_replies {
            self.clone()
                .finish_lead_reply(&task_id, reply, tool_actions)
                .await;
        }
        Ok(())
    }
}
