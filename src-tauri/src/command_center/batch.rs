//! 「安排下一批」在 `CommandCenterService` 一侧的流程（v0.10.0 任务批次（原「需求3」））：封存上一批并建
//! 新批次之后请分派者出方案、方案落地、走不通时收场。批次是什么、档案库里的事务与
//! 状态口径在 `batches.rs`；提示词在 `batch_prompts.rs`；出方案的重试循环本身仍在
//! `mod.rs` 的 `run_dispatch`（三种来路共用），这里只有它专属的两头。

use std::collections::HashMap;
use std::sync::Arc;

use super::batches::{Batch, BatchRecord};
use super::confirm;
use super::launcher::{DISPATCH_BUSY_ERR, DISPATCH_TIMEOUT_ERR};
use super::model::*;
use super::plan_build::{allocate_step_id, plan_summary, steps_from_plan};
use super::prompts::PlannedStep;
use super::service::CommandCenterService;

/// 请分派者出一次方案是为了什么（[`CommandCenterService::run_dispatch`] 的三种来路）。
#[derive(Debug, Clone)]
pub(crate) enum DispatchJob {
    /// 新任务拆步（落进第 1 批）。
    Initial,
    /// 按用户要求改写**最新批次**的方案。
    Replan(String),
    /// 安排下一批：批次行已经建好（`Store::begin_batch`），按它的要求出方案。
    Batch { batch_no: u32 },
}

/// 一个任务在某一刻的批次与步骤：用来取「某一批之前的各批」——给分派者安排下一批时
/// 参考（[`CommandCenterService::run_dispatch`]），或给第 2 批起的执行者当「前情」
/// （`engine.rs` 的 `run_step`）。
pub(super) struct PriorBatches {
    batches: Vec<Batch>,
    /// 步骤按批次归堆（批次号升序）。
    grouped: Vec<(u32, Vec<Step>)>,
}

impl PriorBatches {
    pub(super) fn new(batches: &[Batch], steps: &[Step]) -> PriorBatches {
        let mut grouped: HashMap<u32, Vec<Step>> = HashMap::new();
        for step in steps {
            grouped.entry(step.batch_no).or_default().push(step.clone());
        }
        let mut grouped: Vec<(u32, Vec<Step>)> = grouped.into_iter().collect();
        grouped.sort_by_key(|(no, _)| *no);
        PriorBatches {
            batches: batches.to_vec(),
            grouped,
        }
    }

    /// 从档案库读一个任务的批次与全部步骤。
    pub(super) async fn load(
        service: &CommandCenterService,
        task_id: &str,
    ) -> Result<PriorBatches, String> {
        let task_id = task_id.to_string();
        let (batches, steps) = service
            .db(move |s| Ok((s.list_batches(&task_id)?, s.list_steps(&task_id)?)))
            .await?;
        Ok(PriorBatches::new(&batches, &steps))
    }

    /// `before` 之前的各批（按批次号升序），每批带着自己的步骤。
    pub(super) fn records(&self, before: u32) -> Vec<BatchRecord<'_>> {
        static EMPTY: Vec<Step> = Vec::new();
        self.batches
            .iter()
            .filter(|b| b.no < before)
            .map(|b| BatchRecord {
                no: b.no,
                instruction: b.instruction.as_deref(),
                steps: self
                    .grouped
                    .iter()
                    .find(|(no, _)| *no == b.no)
                    .map(|(_, s)| s.as_slice())
                    .unwrap_or(&EMPTY),
            })
            .collect()
    }
}

impl CommandCenterService {
    /// 安排下一批（v0.10.0 任务批次（原「需求3」））：任务走完（已完成 / 需要处理 / 已取消）之后，带着
    /// 前面所有批次的结果再安排一轮。`instruction` 是人对这一批的要求。
    ///
    /// 先在一个事务里封存上一批、建新批次、任务转「分派中」并写时间线；落库之后才做
    /// 副作用（中止被封存的执行中步骤的回合）。随后请分派者出方案并落地——和重新分派
    /// 一样等到方案出来才返回（可能要几分钟），期间的进展经事件出口通知。
    pub async fn add_batch(
        self: &Arc<Self>,
        task_id: &str,
        instruction: &str,
    ) -> Result<(), String> {
        let instruction = instruction.trim();
        if instruction.is_empty() {
            return Err("安排下一批时要写一句这一批要做什么".to_string());
        }
        let now = self.now();
        let begun = {
            let task_id = task_id.to_string();
            let instruction = instruction.to_string();
            self.db(move |s| s.begin_batch(&task_id, &instruction, now))
                .await?
        };
        self.emit_all(&begun.events);
        // 封存时还在执行的步骤：现在才中止它们的回合（落库前刚拉起的也在追踪表里）。
        // 它们不会再被拉起。
        for step in &begun.sealed_steps {
            if let Some(key) = self.tracked_key_for_step(&step.id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        self.forget_requests(&begun.closed_requests);
        // 主智能体上一轮没答完的那一轮还在跑的话（上一批没安排成、超时留下的），按人这次的决定先停下。
        self.supersede_stale_plan_turn(task_id).await;
        let batch_no = begun.batch.no;
        // 前面批次的树收拾一遍（v0.10.2 需求16，02 第 2.2 节「任务完成、安排下一批」）：已合并、干净的
        // 删掉，脏的 / 没合并的留着并在时间线里写明。不挡新一批的安排，后台做。
        {
            let me = Arc::clone(self);
            let id = task_id.to_string();
            self.spawn_job(async move {
                super::step_worktree::sweep_task_worktrees(&me, &id, Some(batch_no), "安排下一批")
                    .await;
            });
        }
        self.clone()
            .run_dispatch(task_id.to_string(), DispatchJob::Batch { batch_no }, None)
            .await
            .map(|_| ())
    }

    /// 新批次的方案落地（和 `apply_initial_plan` 同一条路）：步骤入库（落进这一批、序号
    /// 接着前面批次往下排、id 带批次前缀），任务标题不变，方案摘要换成这一批的；开着
    /// 确认门就停在「方案待确认」。比较后再写（D1）：任务此刻还在分派中才落地。
    pub(super) async fn apply_batch_plan(
        &self,
        task: Task,
        batch_no: u32,
        existing: &[Step],
        plan: &[PlannedStep],
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        // 新步骤的 id 不能和任何批次的撞；序号接在任务里最大的序号后面。
        let mut used: Vec<String> = existing.iter().map(|s| s.id.clone()).collect();
        let mut real: HashMap<String, String> = HashMap::new();
        for p in plan {
            let id = allocate_step_id(&task.id, &p.id, &mut used, batch_no);
            real.insert(p.id.clone(), id);
        }
        let first_position = existing.iter().map(|s| s.position).max().unwrap_or(0) + 1;
        let mut steps = steps_from_plan(
            &task.id,
            plan,
            &|plan_id: &str| real.get(plan_id).cloned().unwrap_or_default(),
            first_position,
            batch_no,
            now,
            existing,
        );
        // 落库前把**整个任务**的步骤排成连续的 1 … N（02 第 5 条）：前面的批次本来就连续，
        // 这一过是立规矩；万一存量有跳号，也在这里一并压齐（只动编号那一列，不整行覆盖）。
        let mut combined: Vec<Step> = existing.to_vec();
        combined.extend(steps.iter().cloned());
        let moved = super::plan_build::renumber(&mut combined);
        let position_of: HashMap<&str, u32> = combined
            .iter()
            .map(|s| (s.id.as_str(), s.position))
            .collect();
        for step in &mut steps {
            if let Some(position) = position_of.get(step.id.as_str()) {
                step.position = *position;
            }
        }
        let mut next = task;
        next.plan_summary = Some(plan_summary(&steps));
        // 新一批的方案一律过确认门（v0.10.0 任务批次定下的口径；v0.10.3 集中测试 P-3 修复）：
        // 「安排下一批 → 出方案 → 停待确认 → 人确认再执行」——安排下一批请分派者出的是**新的活**
        // （新的批次、新的步骤），不是对现有方案的调整，不落 v0.10.2 需求15 D1「之后的调整落地就
        // 接着跑」那条规则（那条管的是重出方案与人在界面上的追加 / 改 / 挪 / 删；`confirm.rs` 的
        // 「之后」清单里把安排下一批误列了进去，批次确认门的文案 [`awaiting_confirmation_text_for`]
        // 与 [`confirm_in_store`] 的「已确认第 N 批」却一直是按「新批次必停」写的——两处打架，
        // 2026-12-26 集中测试 SR-1 抓到：安排第 2 批后任务直接 active）。修后：落地即停
        // 「方案待确认」（`write_plan_rows` 按落地状态把 `plan_confirmed` 置回 false，巡检按住
        // 新批次的步骤），人点「开始执行」才接着跑；时间线写「第 N 批方案已出，共 X 步，确认后才会
        // 开始执行」。人工审核档同口径（多一道确认不吃亏）；auto_run 的任务也不例外——自动执行
        // 开关管的是第一次出方案，安排下一批是之后每一次人对新一批的主动安排。
        let confirm_plan = true;
        let awaiting = confirm_plan;
        next.status = confirm::status_after_plan(confirm_plan, &steps, false);
        next.updated_at = now;
        let listing = steps
            .iter()
            .map(|s| format!("{}. {}", s.position, s.title))
            .collect::<Vec<_>>()
            .join("；");
        let (kind, text) = if awaiting {
            (
                confirm::AWAITING_CONFIRMATION,
                confirm::awaiting_confirmation_text_for(batch_no, steps.len()),
            )
        } else {
            (
                "plan_ready",
                format!(
                    "分派者已给出第 {batch_no} 批的方案（共 {} 步）：{listing}",
                    steps.len()
                ),
            )
        };
        let mut events = vec![NewEvent::new(&next.id, None, kind, text, None, now)];
        // 沿用会话的步骤各记一句开头（v0.10.3 需求10）：这一步时间线的第一笔。
        let inherited: Vec<Step> = steps
            .iter()
            .filter(|step| step.session_from.is_some())
            .cloned()
            .collect();
        events.extend(super::plan_build::session_inherit_events(
            &inherited, existing,
        ));
        // 带模型的步骤各记一句「模型用 …」（2026-12-24 批次02 反馈）：
        // 方案里写了模型的那几步，时间线上看得见。
        events.extend(super::plan_build::model_set_events(&steps));
        events.extend(super::talk::plan_record_event(&next.id, record, now));
        // 记一版方案修订（v0.10.2 需求15，02 第 7 条）：reason 是人对这一批的要求；快照是整个任务
        // 当时的完整方案（前面的批次 + 这一批，编号重排后）。
        let revision = super::plan_revisions::NewPlanRevision {
            source: super::plan_revisions::SOURCE_BATCH,
            actor: super::plan_revisions::ACTOR_LEAD,
            reason: record
                .and_then(|value| value.get("reason"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            summary: format!("第 {batch_no} 批，共 {} 步", steps.len()),
            plan_json: super::plan_revisions::plan_snapshot_json(&combined),
            settings_json: None,
        };
        let stored = next.clone();
        // 落地后数据集记账要用步骤行，闭包拿走一份克隆。
        let landed_steps = steps.clone();
        let written = self
            .db(move |s| {
                s.apply_plan(
                    &stored,
                    &steps,
                    &[],
                    &[],
                    &events,
                    &moved,
                    Some(&revision),
                    &[TaskStatus::Dispatching],
                    // 下一批不碰任务标题（确认87：只有首版方案在人没改过名时才写标题）。
                    None,
                )
            })
            .await?;
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "方案").await);
        };
        // 数据集记账（v0.10.3 需求1）：这一批里写了执行者的步骤各记一笔。
        self.record_landed_dispatches(&next, plan, &landed_steps)
            .await;
        // 新一批的方案落地 = 任务又动起来了：从「已清过树」的名单里拿出去，这一批收场时照常再清。
        self.rearm_worktree_sweep(&next.id);
        self.emit_all(&written);
        Ok(next)
    }

    /// 新批次没能安排成功（分派者连续给不出方案 / 超时）：撤掉这个还没有步骤的批次，
    /// 任务回到上一批的状态，写一条时间线。撤批的事务在 `Store::withdraw_batch`
    /// （比较后再写，D1）。
    pub(super) async fn batch_gave_up(&self, task: &Task, batch_no: u32, error: &str, tries: u32) {
        let now = self.now();
        let text = if error == DISPATCH_TIMEOUT_ERR {
            format!("等待分派者回应超时，第 {batch_no} 批没有安排成功。可以再安排一次，或换一个分派模型")
        } else if error == DISPATCH_BUSY_ERR {
            // 这一轮没发出去：主智能体上一轮没答完的那一轮一直没收场（v0.10.1 需求4 评审修复）。
            format!("分派者上一轮还没停下来，第 {batch_no} 批没有安排成功。可以再安排一次，或换一个分派模型")
        } else {
            format!(
                "没能安排第 {batch_no} 批：连续 {tries} 次都没有拿到可执行的方案：{error}。可以再安排一次，或换一个分派模型"
            )
        };
        let event = NewEvent::new(&task.id, None, "dispatch_gave_up", text, None, now);
        if let Ok(Some(written)) = self
            .db({
                let task_id = task.id.clone();
                move |s| s.withdraw_batch(&task_id, now, &event)
            })
            .await
        {
            self.emit_event(&written);
        }
    }

    /// 安排下一批的那一轮被人停止（v0.10.1 需求4 L4）：这一批撤掉，任务回到上一批的状态，
    /// 时间线上写明是人点的停止（引擎不再重试）。
    pub(super) async fn batch_stopped(&self, task: &Task, batch_no: u32) {
        let now = self.now();
        let text =
            format!("你点了停止，第 {batch_no} 批没有安排成功。可以再安排一次，或换一个分派模型");
        let event = NewEvent::new(&task.id, None, "dispatch_gave_up", text, None, now);
        if let Ok(Some(written)) = self
            .db({
                let task_id = task.id.clone();
                move |s| s.withdraw_batch(&task_id, now, &event)
            })
            .await
        {
            self.emit_event(&written);
        }
    }
}
